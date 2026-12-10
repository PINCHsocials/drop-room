'use strict';
// Drop Room: a local content app with separate Work and Personal spaces.
// No installs beyond Node and ffmpeg.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const os = require('os');
const createSpace = require('./engine');

const ROOT = __dirname;
const PKG = () => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')); } catch (e) { return {}; } };
// When installed by install.ps1 the app lives in "Drop Room\\app" and the videos and plans live in "Drop Room\\data", so an update never touches them.
const INSTALLED = fs.existsSync(path.join(ROOT, '.installed'));
const DATA = process.env.DROP_ROOM_DATA || (INSTALLED ? path.join(ROOT, '..', 'data') : path.join(ROOT, 'data'));
const PUB = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 4173);
const HOST = '127.0.0.1';
const C = {
  FFMPEG: process.env.FFMPEG || 'ffmpeg',
  FFPROBE: process.env.FFPROBE || 'ffprobe',
  FONT_SRC: path.join(ROOT, 'fonts', 'Fredoka.ttf'),
  VIDEO_EXT: new Set(['.mp4', '.mov', '.m4v', '.mkv', '.avi', '.mts', '.m2ts', '.webm', '.mxf', '.insv']),
  AUDIO_EXT: new Set(['.mp3', '.m4a', '.wav', '.aac', '.ogg', '.flac'])
};
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

// On Windows, programs installed a minute ago may not be on this window's PATH yet. Read the saved PATH so ffmpeg is found.
if (process.platform === 'win32') {
  try {
    const out = require('child_process').execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"], { windowsHide: true, timeout: 8000 }).toString().trim();
    if (out) process.env.PATH = out + ';' + (process.env.PATH || '');
  } catch (e) { /* ignore */ }
}
fs.mkdirSync(path.join(DATA, 'spaces'), { recursive: true });

// ---------- spaces ----------
const SPACES_FILE = path.join(DATA, 'spaces.json');
let spaces = [];
try { spaces = JSON.parse(fs.readFileSync(SPACES_FILE, 'utf8')); } catch (e) { /* first run */ }
function saveSpaces() {
  const tmp = SPACES_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(spaces, null, 1));
  fs.renameSync(tmp, SPACES_FILE);
}
if (!spaces.length) {
  spaces = [{ id: 'work', name: 'Work', pin: null }, { id: 'personal', name: 'Personal', pin: null }];
  // bring over data from the first version (it had a single space)
  const old = path.join(DATA, 'db.json');
  if (fs.existsSync(old)) {
    const dest = path.join(DATA, 'spaces', 'work');
    fs.mkdirSync(dest, { recursive: true });
    for (const n of ['db.json', 'thumbs', 'renders', 'covers', 'tmp']) {
      try { fs.renameSync(path.join(DATA, n), path.join(dest, n)); } catch (e) { /* ignore */ }
    }
  }
  saveSpaces();
}
const engines = new Map();
function engineFor(id) {
  if (!engines.has(id)) engines.set(id, createSpace(path.join(DATA, 'spaces', id), C));
  return engines.get(id);
}

// ---------- PIN lock (a light privacy lock, not encryption) ----------
const tokens = new Map(); // token -> spaceId
const fails = new Map(); // spaceId -> { n, until }
function hashPin(pin, salt) { return crypto.scryptSync(String(pin), salt, 32).toString('hex'); }
function cookieName(id) { return 'dr_' + id; }
function getCookie(req, name) {
  const m = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '='));
  return m ? m.slice(name.length + 1) : '';
}
function isUnlocked(req, sp) {
  if (!sp.pin) return true;
  const t = getCookie(req, cookieName(sp.id));
  return !!t && tokens.get(t) === sp.id;
}
function publicSpace(req, sp) { return { id: sp.id, name: sp.name, locked: !!sp.pin, unlocked: isUnlocked(req, sp) }; }

// ---------- helpers ----------
function json(res, code, obj, headers = {}) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers));
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 1e6) { reject(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}
function sh(cmd, args) {
  return new Promise(resolve => execFile(cmd, args, { windowsHide: true, timeout: 8000 }, (err, so, se) => resolve(err ? '' : String(so || se).split('\n')[0])));
}
async function health() {
  return { ffmpeg: await sh(C.FFMPEG, ['-version']), ffprobe: await sh(C.FFPROBE, ['-version']), font: fs.existsSync(C.FONT_SRC), node: process.version };
}
function sendStatic(req, res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

function cmpVer(a, b) {
  const x = String(a).split('.').map(n => parseInt(n, 10) || 0), y = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); }
  return 0;
}
function runCmd(cmd, args) {
  return new Promise((resolve, reject) => execFile(cmd, args, { windowsHide: true, maxBuffer: 1 << 26 }, (e, so, se) => e ? reject(new Error(String(se || e.message).slice(0, 300))) : resolve(so)));
}
let updating = false;
async function applyUpdate() {
  if (updating) throw new Error('An update is already running.');
  updating = true;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droproom-'));
  try {
    const url = process.env.DROP_ROOM_ZIP_URL || `https://github.com/${PKG().repo}/archive/refs/heads/main.zip`;
    const r = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error('Could not download the new version.');
    const zip = path.join(tmp, 'new.zip');
    fs.writeFileSync(zip, Buffer.from(await r.arrayBuffer()));
    const out = path.join(tmp, 'x');
    fs.mkdirSync(out);
    if (process.platform === 'win32') await runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${out.replace(/'/g, "''")}' -Force`]);
    else await runCmd('unzip', ['-q', '-o', zip, '-d', out]);
    const tops = fs.readdirSync(out);
    const src = tops.length === 1 && fs.statSync(path.join(out, tops[0])).isDirectory() ? path.join(out, tops[0]) : out;
    if (!fs.existsSync(path.join(src, 'server.js')) || !fs.existsSync(path.join(src, 'engine.js'))) throw new Error('The download did not look like Drop Room.');
    const skip = new Set(['data', '.installed', '.git', 'node_modules']);
    for (const name of fs.readdirSync(src)) {
      if (skip.has(name)) continue;
      fs.cpSync(path.join(src, name), path.join(ROOT, name), { recursive: true, force: true });
    }
    const v = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8')).version;
    return { ok: true, version: v };
  } finally {
    updating = false;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

const server = http.createServer(async (req, res) => {
  try {
    // only answer requests that really came to this computer (blocks other websites from talking to it)
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) { res.writeHead(403); return res.end('forbidden'); }
    const origin = req.headers.origin;
    if (origin && req.method !== 'GET' && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) { res.writeHead(403); return res.end('forbidden'); }

    const u = new URL(req.url, 'http://localhost');
    const p = decodeURIComponent(u.pathname);

    if (req.method === 'GET' && p === '/api/health') return json(res, 200, await health());

    // version and updates
    if (p === '/api/version' && req.method === 'GET') {
      const cur = PKG().version || '0.0.0';
      let latest = '', err = '';
      try {
        const r = await fetch(process.env.DROP_ROOM_RAW_URL || `https://raw.githubusercontent.com/${PKG().repo}/main/package.json?t=${Date.now()}`, { signal: AbortSignal.timeout(8000) });
        if (r.ok) latest = (await r.json()).version || ''; else err = 'Could not reach the update page.';
      } catch (e) { err = 'Could not reach the update page. Check your internet.'; }
      return json(res, 200, { current: cur, latest, newer: !!latest && cmpVer(latest, cur) > 0, error: err });
    }
    if (p === '/api/update' && req.method === 'POST') {
      try { return json(res, 200, await applyUpdate()); } catch (e) { return json(res, 500, { error: 'The update did not work: ' + (e.message || e) }); }
    }

    // spaces list and PIN actions
    if (p === '/api/spaces' && req.method === 'GET') return json(res, 200, { spaces: spaces.map(s => publicSpace(req, s)) });
    if (p === '/api/spaces' && req.method === 'POST') {
      const b = await readBody(req);
      const name = String(b.name || '').trim().slice(0, 30);
      if (!name) return json(res, 400, { error: 'Give the space a name.' });
      let id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'space';
      while (spaces.some(s => s.id === id)) id += '-' + crypto.randomBytes(1).toString('hex');
      spaces.push({ id, name, pin: null });
      saveSpaces();
      return json(res, 200, { id });
    }
    let m;
    if ((m = /^\/api\/spaces\/([\w-]+)\/(unlock|lock|setpin|rename)$/.exec(p)) && req.method === 'POST') {
      const sp = spaces.find(s => s.id === m[1]);
      if (!sp) return json(res, 404, { error: 'No such space.' });
      const b = await readBody(req);
      const cookieBase = `${cookieName(sp.id)}=`;
      if (m[2] === 'unlock') {
        if (!sp.pin) return json(res, 200, { ok: true });
        const f = fails.get(sp.id) || { n: 0, until: 0 };
        if (Date.now() < f.until) return json(res, 429, { error: 'Too many tries. Wait a little and try again.' });
        const ok = crypto.timingSafeEqual(Buffer.from(hashPin(b.pin || '', sp.pin.salt)), Buffer.from(sp.pin.hash));
        if (!ok) {
          f.n += 1;
          if (f.n >= 5) { f.n = 0; f.until = Date.now() + 30000; }
          fails.set(sp.id, f);
          return json(res, 401, { error: 'That PIN is not right.' });
        }
        fails.delete(sp.id);
        const t = crypto.randomBytes(24).toString('hex');
        tokens.set(t, sp.id);
        return json(res, 200, { ok: true }, { 'Set-Cookie': `${cookieBase}${t}; Path=/; HttpOnly; SameSite=Strict` });
      }
      if (m[2] === 'lock') {
        const t = getCookie(req, cookieName(sp.id));
        tokens.delete(t);
        return json(res, 200, { ok: true }, { 'Set-Cookie': `${cookieBase}; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
      }
      if (m[2] === 'rename') {
        if (!isUnlocked(req, sp)) return json(res, 401, { error: 'locked' });
        const name = String(b.name || '').trim().slice(0, 30);
        if (!name) return json(res, 400, { error: 'Give it a name.' });
        sp.name = name; saveSpaces();
        return json(res, 200, { ok: true });
      }
      if (m[2] === 'setpin') {
        if (!isUnlocked(req, sp)) return json(res, 401, { error: 'locked' });
        const pin = String(b.pin || '');
        if (!pin) { sp.pin = null; saveSpaces(); return json(res, 200, { ok: true }); } // empty = remove the lock
        if (pin.length < 4 || pin.length > 40) return json(res, 400, { error: 'Use a PIN with 4 or more characters.' });
        const salt = crypto.randomBytes(12).toString('hex');
        sp.pin = { salt, hash: hashPin(pin, salt) };
        saveSpaces();
        const t = crypto.randomBytes(24).toString('hex');
        tokens.set(t, sp.id);
        return json(res, 200, { ok: true }, { 'Set-Cookie': `${cookieBase}${t}; Path=/; HttpOnly; SameSite=Strict` });
      }
    }

    // everything for one space lives under /s/<id>/
    if ((m = /^\/s\/([\w-]+)(\/.*)$/.exec(p))) {
      const sp = spaces.find(s => s.id === m[1]);
      if (!sp) { res.writeHead(404); return res.end('no such space'); }
      if (!isUnlocked(req, sp)) return json(res, 401, { error: 'locked' });
      u.pathname = m[2];
      const done = await engineFor(sp.id).handle(req, res, m[2], u);
      if (!done && !res.headersSent) { res.writeHead(404); res.end('not found'); }
      return;
    }

    // the page and fonts
    if (req.method === 'GET') {
      if (p.startsWith('/fonts/')) return sendStatic(req, res, path.join(ROOT, 'fonts', path.basename(p)));
      const f = p === '/' ? 'index.html' : path.basename(p);
      return sendStatic(req, res, path.join(PUB, f));
    }
    res.writeHead(404); res.end('not found');
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: String(e.message || e) });
  }
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.log(`\nDrop Room is already running (port ${PORT} is busy). Open http://localhost:${PORT} in Chrome.\n`);
  else console.log(e);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\nDrop Room is running.\nOpen ${url} in Chrome.\nKeep this window open while you use it. Close it to stop.\n`);
  if (!process.env.NO_OPEN) {
    try {
      if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } catch (e) { /* ignore */ }
  }
});
