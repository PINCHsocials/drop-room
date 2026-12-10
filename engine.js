'use strict';
// One "space" (Work, Personal, ...). Each space has its own folder, footage, projects, calendar, stats and video library.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

module.exports = function createSpace(DATA, C) {
const { FFMPEG, FFPROBE, FONT_SRC, VIDEO_EXT, AUDIO_EXT } = C;
for (const d of ['', 'thumbs', 'renders', 'covers', 'tmp']) fs.mkdirSync(path.join(DATA, d), { recursive: true });

// ---------- tiny database (one JSON file) ----------
const DB_FILE = path.join(DATA, 'db.json');
const defaults = () => ({
  settings: { footageDirs: [], musicDir: '', fontFile: '', quality: '1080', secPerClip: 4, brand: {} },
  clips: {}, projects: {}, calendar: [], stats: [], rules: [], covers: [], lastSheet: [], library: [], libFolders: [], ideas: []
});
let db = defaults();
try { db = Object.assign(defaults(), JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) { /* first run */ }
db.settings = Object.assign(defaults().settings, db.settings);
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
    fs.renameSync(tmp, DB_FILE);
  }, 150);
}
const uid = (p = '') => p + crypto.randomBytes(5).toString('hex');

// ---------- helpers ----------
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, Object.assign({ maxBuffer: 64 * 1024 * 1024, windowsHide: true }, opts), (err, stdout, stderr) => {
      if (err) { err.stderr = String(stderr || ''); return reject(err); }
      resolve({ stdout, stderr });
    });
  });
}
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 5e6) { reject(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const safeName = s => String(s || '').replace(/[^\w.\- ]+/g, '').trim();

function qualitySize(aspect, q) {
  const big = db.settings.quality === '4k' && q === 'final';
  const f = q === 'rough' ? 0.5 : big ? 2 : 1;
  const [w, h] = aspect === '9:16' ? [1080, 1920] : [1920, 1080];
  return [Math.round(w * f / 2) * 2, Math.round(h * f / 2) * 2];
}

// ---------- footage scan ----------
const scan = { running: false, total: 0, done: 0, current: '', errors: [], started: 0 };

async function probe(file) {
  const { stdout } = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const j = JSON.parse(stdout);
  const v = (j.streams || []).find(s => s.codec_type === 'video');
  if (!v) throw new Error('no video stream');
  const hasAudio = (j.streams || []).some(s => s.codec_type === 'audio');
  let w = v.width, h = v.height;
  let rot = 0;
  if (v.tags && v.tags.rotate) rot = Math.abs(Number(v.tags.rotate)) % 360;
  for (const sd of v.side_data_list || []) if (sd.rotation !== undefined) rot = Math.abs(Number(sd.rotation)) % 360;
  if (rot === 90 || rot === 270) [w, h] = [h, w];
  const dur = Number((j.format && j.format.duration) || v.duration || 0);
  const created = (j.format && j.format.tags && (j.format.tags.creation_time || j.format.tags['com.apple.quicktime.creationdate'])) || null;
  return { dur, w, h, hasAudio, codec: v.codec_name, created };
}

async function makeThumb(id, file, dur) {
  const out = path.join(DATA, 'thumbs', id + '.jpg');
  if (fs.existsSync(out)) return;
  const t = Math.min(1.5, Math.max(0, dur * 0.2));
  await run(FFMPEG, ['-y', '-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '5', out]);
}

function walk(dir, out, depth = 0) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    if (e.name.startsWith('.') || e.name === '$RECYCLE.BIN' || e.name === 'System Volume Information') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < 8) walk(p, out, depth + 1); }
    else if (VIDEO_EXT.has(path.extname(e.name).toLowerCase())) out.push(p);
  }
}

async function runScan() {
  if (scan.running) return;
  Object.assign(scan, { running: true, total: 0, done: 0, current: '', errors: [], started: Date.now() });
  try {
    const files = [];
    for (const d of db.settings.footageDirs) walk(d, files);
    scan.total = files.length;
    let idx = 0;
    const worker = async () => {
      while (idx < files.length) {
        const f = files[idx++];
        scan.current = path.basename(f);
        try {
          const st = fs.statSync(f);
          const id = crypto.createHash('sha1').update(f + '|' + st.size + '|' + Math.round(st.mtimeMs)).digest('hex').slice(0, 12);
          if (!db.clips[id]) {
            const p = await probe(f);
            const date = p.created ? new Date(p.created) : new Date(st.mtimeMs);
            db.clips[id] = {
              id, file: f, name: path.basename(f), dir: path.dirname(f), size: st.size,
              dur: p.dur, w: p.w, h: p.h, hasAudio: p.hasAudio, codec: p.codec,
              date: (isNaN(date) ? new Date(st.mtimeMs) : date).toISOString(), tags: ''
            };
          }
          await makeThumb(id, f, db.clips[id].dur);
        } catch (e) { scan.errors.push(path.basename(f) + ': ' + String(e.message).slice(0, 120)); }
        scan.done++;
      }
    };
    await Promise.all([worker(), worker()]);
    // drop clips whose files vanished (card removed) only if inside a scanned folder that exists
    for (const id of Object.keys(db.clips)) {
      const c = db.clips[id];
      if (!fs.existsSync(c.file)) c.missing = true; else delete c.missing;
    }
    save();
  } catch (e) { scan.errors.push(String(e.message)); }
  scan.running = false; scan.current = '';
}

// ---------- rendering ----------
const jobs = new Map();

function atempoChain(s) {
  const parts = [];
  while (s > 2.0001) { parts.push(2); s /= 2; }
  while (s < 0.4999) { parts.push(0.5); s /= 0.5; }
  parts.push(Math.round(s * 10000) / 10000);
  return parts.map(p => 'atempo=' + p).join(',');
}

function projectPlan(p) {
  const items = (p.items || []).map(it => {
    const c = db.clips[it.clipId];
    if (!c) return null;
    const inn = clamp(num(it.in, 0), 0, Math.max(0, c.dur - 0.1));
    let out = num(it.out, c.dur);
    if (!out || out > c.dur) out = c.dur;
    if (out <= inn + 0.1) out = Math.min(c.dur, inn + 0.5);
    const speed = clamp(num(it.speed, 1) || 1, 0.25, 8);
    return { clip: c, inn, out, speed, mute: !!it.mute, outDur: (out - inn) / speed };
  }).filter(Boolean);
  const total = items.reduce((a, b) => a + b.outDur, 0);
  return { items, total };
}

function startRender(p, q) {
  const plan = projectPlan(p);
  if (!plan.items.length) throw new Error('This project has no clips yet.');
  const id = uid('job_');
  const dir = path.join(DATA, 'tmp', id);
  fs.mkdirSync(dir, { recursive: true });
  const [W, H] = qualitySize(p.aspect || '16:9', q);
  const fit = p.fit || (p.aspect === '9:16' ? 'fill' : 'fit');
  const FPS = 30;

  const args = ['-y', '-hide_banner', '-v', 'error', '-nostdin'];
  const f = [];
  plan.items.forEach((it, i) => {
    args.push('-ss', it.inn.toFixed(3), '-t', (it.out - it.inn).toFixed(3), '-i', it.clip.file);
    const scale = fit === 'fill'
      ? `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`
      : `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`;
    f.push(`[${i}:v]${scale},setsar=1,fps=${FPS},setpts=(PTS-STARTPTS)/${it.speed},format=yuv420p[v${i}]`);
    if (it.clip.hasAudio && !it.mute) {
      f.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,${atempoChain(it.speed)},asetpts=PTS-STARTPTS[a${i}]`);
    } else {
      f.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${it.outDur.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`);
    }
  });
  f.push(plan.items.map((_, i) => `[v${i}][a${i}]`).join('') + `concat=n=${plan.items.length}:v=1:a=1[vc][ac]`);

  let vlabel = 'vc';
  const hasFont = fs.existsSync(FONT_SRC) || (db.settings.fontFile && fs.existsSync(db.settings.fontFile));
  if (hasFont) {
    const fontSrc = db.settings.fontFile && fs.existsSync(db.settings.fontFile) ? db.settings.fontFile : FONT_SRC;
    fs.copyFileSync(fontSrc, path.join(dir, 'font.ttf'));
  }
  if (p.title && hasFont) {
    fs.writeFileSync(path.join(dir, 'title.txt'), String(p.title), 'utf8');
    const ts = clamp(num(p.titleSecs, 3), 1, 10);
    const fs_ = Math.round(H * (p.aspect === '9:16' ? 0.045 : 0.075));
    f.push(`[${vlabel}]drawtext=fontfile=font.ttf:textfile=title.txt:fontcolor=${titleColor()}:fontsize=${fs_}:x=(w-text_w)/2:y=(h-text_h)/2:borderw=3:bordercolor=black@0.35:` +
      `shadowcolor=black@0.4:shadowx=3:shadowy=3:alpha='if(lt(t,0.5),t/0.5,if(lt(t,${ts}),1,max(0,1-(t-${ts})/0.6)))'[vt]`);
    vlabel = 'vt';
  }
  if (p.srt && String(p.srt).trim()) {
    fs.writeFileSync(path.join(dir, 'subs.srt'), String(p.srt), 'utf8');
    const fsz = p.aspect === '9:16' ? 16 : 14;
    const mv = p.aspect === '9:16' ? 110 : 40;
    f.push(`[${vlabel}]subtitles=subs.srt:force_style='Alignment=2,FontSize=${fsz},Outline=2,Shadow=0,MarginV=${mv}'[vs]`);
    vlabel = 'vs';
  }

  let alabel = 'ac';
  let nIn = plan.items.length;
  const mix = [];
  const musicFile = p.music && p.music.file && fs.existsSync(p.music.file) ? p.music.file : null;
  if (musicFile) {
    args.push('-stream_loop', '-1', '-i', musicFile);
    f.push(`[${nIn}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${clamp(num(p.music.volume, 0.25), 0, 2)},afade=t=in:d=1[mu]`);
    mix.push('mu'); nIn++;
  }
  const voFile = p.vo && p.vo.file && fs.existsSync(p.vo.file) ? p.vo.file : null;
  if (voFile) {
    args.push('-i', voFile);
    f.push(`[${nIn}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${clamp(num(p.vo.volume, 1), 0, 3)}[vo]`);
    mix.push('vo'); nIn++;
  }
  if (mix.length) {
    f.push(`[ac]${mix.map(m => '[' + m + ']').join('')}amix=inputs=${mix.length + 1}:duration=first:dropout_transition=2:normalize=0[am]`);
    alabel = 'am';
  }
  const fadeStart = Math.max(0, plan.total - 1.2).toFixed(2);
  f.push(`[${alabel}]afade=t=out:st=${fadeStart}:d=1.2[afin]`);

  const outName = `${p.id}-${q}-${Date.now()}.mp4`;
  const outPath = path.join(DATA, 'renders', outName);
  const preset = q === 'rough' ? 'ultrafast' : 'veryfast';
  const crf = q === 'rough' ? '30' : '19';
  args.push('-filter_complex', f.join(';'), '-map', `[${vlabel}]`, '-map', '[afin]',
    '-t', plan.total.toFixed(3), '-c:v', 'libx264', '-preset', preset, '-crf', crf, '-pix_fmt', 'yuv420p', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-progress', 'pipe:1', outPath);

  const job = { id, projectId: p.id, quality: q, status: 'running', pct: 0, now: 'Getting ready', out: outName, total: plan.total, error: '', started: Date.now() };
  jobs.set(id, job);
  const bounds = [];
  let acc = 0;
  plan.items.forEach(it => { acc += it.outDur; bounds.push(acc); });

  const proc = spawn(FFMPEG, args, { cwd: dir, windowsHide: true });
  job.proc = proc;
  let errBuf = '';
  proc.stderr.on('data', d => { errBuf += d; if (errBuf.length > 20000) errBuf = errBuf.slice(-20000); });
  let buf = '';
  proc.stdout.on('data', d => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (line.startsWith('out_time_us=') || line.startsWith('out_time_ms=')) {
        const t = Number(line.split('=')[1]) / 1e6;
        if (Number.isFinite(t) && t >= 0) {
          job.pct = clamp(t / plan.total, 0, 0.99);
          let i = bounds.findIndex(b => t < b);
          if (i < 0) i = bounds.length - 1;
          const it = plan.items[i];
          job.now = `${it.speed !== 1 ? 'Speeding up ' + it.speed + 'x: ' : 'Editing '}${it.clip.name}, piece ${i + 1} of ${plan.items.length}`;
        }
      }
    }
  });
  proc.on('error', e => { job.status = 'error'; job.error = 'Could not start ffmpeg. ' + e.message; });
  proc.on('close', code => {
    if (job.status === 'cancelled') { try { fs.unlinkSync(outPath); } catch (e) { /* ignore */ } }
    else if (code === 0 && fs.existsSync(outPath)) {
      job.status = 'done'; job.pct = 1; job.now = 'Done';
      const pr = db.projects[p.id];
      if (pr) {
        pr.outputs = pr.outputs || [];
        pr.outputs.unshift({ file: outName, quality: q, at: new Date().toISOString(), dur: plan.total });
        pr.outputs = pr.outputs.slice(0, 12);
        if (q === 'final') addRenderToLibrary(pr, outName, plan.total);
        save();
      }
    } else if (job.status !== 'error') { job.status = 'error'; job.error = errBuf.split('\n').filter(Boolean).slice(-6).join('\n') || ('ffmpeg exited with code ' + code); }
    job.proc = null;
    fs.rm(dir, { recursive: true, force: true }, () => {});
  });
  return job;
}

// ---------- frames, covers, contact sheet ----------
function frameBuffer(file, t, width = 640) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-v', 'error', '-ss', String(Math.max(0, t)), '-i', file, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-f', 'mjpeg', '-q:v', '4', 'pipe:1'], { windowsHide: true });
    const chunks = [];
    p.stdout.on('data', c => chunks.push(c));
    p.on('error', reject);
    p.on('close', () => { const b = Buffer.concat(chunks); b.length ? resolve(b) : reject(new Error('no frame')); });
  });
}

async function makeCover(clip, t, text, aspect) {
  const id = uid('cover_');
  const dir = path.join(DATA, 'tmp', id);
  fs.mkdirSync(dir, { recursive: true });
  const [W, H] = aspect === '9:16' ? [1080, 1920] : [1280, 720];
  const vf = [`scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`];
  if (text && String(text).trim()) {
    const fontSrc = db.settings.fontFile && fs.existsSync(db.settings.fontFile) ? db.settings.fontFile : FONT_SRC;
    if (fs.existsSync(fontSrc)) {
      fs.copyFileSync(fontSrc, path.join(dir, 'font.ttf'));
      fs.writeFileSync(path.join(dir, 't.txt'), String(text), 'utf8');
      vf.push(`drawtext=fontfile=font.ttf:textfile=t.txt:fontcolor=${titleColor()}:fontsize=${Math.round(H * 0.1)}:x=(w-text_w)/2:y=h*0.72:box=1:boxcolor=black@0.35:boxborderw=24:borderw=3:bordercolor=black@0.3:shadowcolor=black@0.5:shadowx=3:shadowy=3`);
    }
  }
  const outName = id + '.jpg';
  await run(FFMPEG, ['-y', '-v', 'error', '-ss', String(Math.max(0, t)), '-i', clip.file, '-frames:v', '1', '-vf', vf.join(','), '-q:v', '2', path.join(DATA, 'covers', outName)], { cwd: dir });
  fs.rm(dir, { recursive: true, force: true }, () => {});
  return outName;
}

async function makeSheet(ids) {
  const ids2 = ids.filter(i => db.clips[i] && fs.existsSync(path.join(DATA, 'thumbs', i + '.jpg'))).slice(0, 48);
  if (!ids2.length) throw new Error('No thumbnails yet. Scan footage first.');
  const dir = path.join(DATA, 'tmp', uid('sheet_'));
  fs.mkdirSync(dir, { recursive: true });
  const CW = 320, CH = 180, COLS = Math.min(6, ids2.length);
  const args = ['-y', '-v', 'error'];
  const f = [];
  ids2.forEach((id, i) => {
    args.push('-i', path.join(DATA, 'thumbs', id + '.jpg'));
    f.push(`[${i}:v]scale=${CW}:${CH}:force_original_aspect_ratio=decrease,pad=${CW}:${CH}:(ow-iw)/2:(oh-ih)/2:color=black,` +
      (fs.existsSync(FONT_SRC) ? `drawtext=fontfile=font.ttf:text='${i + 1}':fontcolor=white:fontsize=36:box=1:boxcolor=black@0.6:boxborderw=6:x=8:y=8,` : '') + `format=yuvj420p[t${i}]`);
  });
  if (fs.existsSync(FONT_SRC)) fs.copyFileSync(FONT_SRC, path.join(dir, 'font.ttf'));
  const layout = ids2.map((_, i) => `${(i % COLS) * CW}_${Math.floor(i / COLS) * CH}`).join('|');
  if (ids2.length === 1) f.push('[t0]copy[out]');
  else f.push(ids2.map((_, i) => `[t${i}]`).join('') + `xstack=inputs=${ids2.length}:layout=${layout}[out]`);
  const outName = 'sheet-' + Date.now() + '.jpg';
  args.push('-filter_complex', f.join(';'), '-map', '[out]', '-frames:v', '1', '-q:v', '3', path.join(DATA, 'tmp', outName));
  await run(FFMPEG, args, { cwd: dir });
  fs.rm(dir, { recursive: true, force: true }, () => {});
  db.lastSheet = ids2; save();
  return { file: outName, order: ids2.map((id, i) => ({ n: i + 1, id, name: db.clips[id].name })) };
}

// ---------- routes ----------
function sendFile(req, res, file, type) {
  let st;
  try { st = fs.statSync(file); } catch (e) { res.writeHead(404); return res.end('not found'); }
  const range = req.headers.range;
  const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes' };
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let s = m && m[1] ? Number(m[1]) : 0;
    let e = m && m[2] ? Number(m[2]) : st.size - 1;
    if (s >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    e = Math.min(e, st.size - 1);
    res.writeHead(206, Object.assign(base, { 'Content-Range': `bytes ${s}-${e}/${st.size}`, 'Content-Length': e - s + 1 }));
    fs.createReadStream(file, { start: s, end: e }).pipe(res);
  } else {
    res.writeHead(200, Object.assign(base, { 'Content-Length': st.size }));
    fs.createReadStream(file).pipe(res);
  }
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };

function listMusic() {
  const out = [];
  const d = db.settings.musicDir;
  if (!d) return out;
  const stack = [[d, 0]];
  while (stack.length && out.length < 500) {
    const [dir, depth] = stack.pop();
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) stack.push([p, depth + 1]);
      else if (AUDIO_EXT.has(path.extname(e.name).toLowerCase())) out.push({ file: p, name: e.name });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function listDir(p, withFiles) {
  if (!p) {
    if (process.platform === 'win32') {
      const drives = [];
      for (let c = 65; c <= 90; c++) { const L = String.fromCharCode(c) + ':\\'; try { if (fs.existsSync(L)) drives.push({ name: L, path: L }); } catch (e) { /* skip */ } }
      return { path: '', parent: null, dirs: drives, files: [] };
    }
    p = os.homedir();
  }
  const dirs = [];
  const files = [];
  try {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
      if (e.isDirectory()) dirs.push({ name: e.name, path: path.join(p, e.name) });
      else if (withFiles && VIDEO_EXT.has(path.extname(e.name).toLowerCase())) files.push({ name: e.name, path: path.join(p, e.name) });
    }
  } catch (e) { return { path: p, parent: path.dirname(p), dirs: [], files: [], error: 'Cannot open this folder.' }; }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(p);
  return { path: p, parent: parent === p ? (process.platform === 'win32' ? '' : null) : parent, dirs, files };
}



// ---------- finished video library ----------
function addRenderToLibrary(pr, outName, dur) {
  db.library = db.library || [];
  if (db.library.some(x => x.render === outName)) return;
  const id = uid('v_');
  db.library.unshift({ id, kind: 'render', render: outName, file: '', title: pr.name, folder: 'Unsorted', tags: '', platform: '', status: 'ready', url: '', notes: '', projectId: pr.id, dur, size: 0, addedAt: new Date().toISOString() });
  const out = path.join(DATA, 'renders', outName);
  try { db.library[0].size = fs.statSync(out).size; } catch (e) { /* ignore */ }
  libThumb(id, out, dur).catch(() => {});
}
async function libThumb(id, file, dur) {
  const out = path.join(DATA, 'thumbs', 'lib_' + id + '.jpg');
  const t = Math.min(2, Math.max(0, (dur || 4) * 0.2));
  await run(FFMPEG, ['-y', '-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '5', out]);
}
function titleColor() { const c = (db.settings.brand || {}).titleColor; return /^#[0-9a-fA-F]{6}$/.test(c || '') ? '0x' + c.slice(1) : 'white'; }
function libFile(item) { return item.kind === 'render' ? path.join(DATA, 'renders', path.basename(item.render)) : item.file; }
async function handle(req, res, p, u) {
  let m;
  try {
    // media
    if ((m = /^\/media\/thumb\/(\w+)\.jpg$/.exec(p))) return sendFile(req, res, path.join(DATA, 'thumbs', m[1] + '.jpg'), 'image/jpeg');
    if ((m = /^\/media\/clip\/(\w+)$/.exec(p))) { const c = db.clips[m[1]]; if (!c) { res.writeHead(404); return res.end(); } return sendFile(req, res, c.file, 'video/mp4'); }
    if ((m = /^\/media\/render\/([\w.\-]+)$/.exec(p))) return sendFile(req, res, path.join(DATA, 'renders', path.basename(m[1])), 'video/mp4');
    if ((m = /^\/media\/cover\/([\w.\-]+)$/.exec(p))) return sendFile(req, res, path.join(DATA, 'covers', path.basename(m[1])), 'image/jpeg');
    if ((m = /^\/media\/lib\/(\w+)$/.exec(p))) { const it = (db.library || []).find(x => x.id === m[1]); if (!it) { res.writeHead(404); return res.end(); } return sendFile(req, res, libFile(it), 'video/mp4'); }
    if ((m = /^\/media\/libthumb\/(\w+)\.jpg$/.exec(p))) return sendFile(req, res, path.join(DATA, 'thumbs', 'lib_' + m[1] + '.jpg'), 'image/jpeg');
    if ((m = /^\/media\/sheet\/([\w.\-]+)$/.exec(p))) return sendFile(req, res, path.join(DATA, 'tmp', path.basename(m[1])), 'image/jpeg');
    if (p === '/api/frame') {
      const c = db.clips[u.searchParams.get('id')];
      if (!c) { res.writeHead(404); return res.end(); }
      try {
        const b = await frameBuffer(c.file, num(u.searchParams.get('t'), 0), clamp(num(u.searchParams.get('w'), 640), 160, 1280));
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
        return res.end(b);
      } catch (e) { res.writeHead(404); return res.end(); }
    }

    // api
    if (p === '/api/state') {
      return json(res, 200, {
        settings: db.settings, clips: Object.values(db.clips), projects: Object.values(db.projects),
        calendar: db.calendar, stats: db.stats, rules: db.rules, covers: db.covers, scan, music: listMusic(), library: db.library, libFolders: db.libFolders, ideas: db.ideas,
        jobs: [...jobs.values()].map(j => ({ id: j.id, projectId: j.projectId, quality: j.quality, status: j.status, pct: j.pct, now: j.now, out: j.out, error: j.error })).slice(-10)
      });
    }
    if (p === '/api/lib' && req.method === 'POST') {
      const b = await readBody(req);
      db.library = db.library || [];
      let it = b.id ? db.library.find(x => x.id === b.id) : null;
      if (!it) {
        const file = String(b.file || '');
        if (!file || !fs.existsSync(file)) return json(res, 400, { error: 'I cannot find that video file.' });
        let dur = 0;
        try { dur = (await probe(file)).dur; } catch (e) { return json(res, 400, { error: 'That does not look like a video file.' }); }
        const id = uid('v_');
        it = { id, kind: 'external', render: '', file, title: path.basename(file).replace(/\.\w+$/, ''), folder: 'Unsorted', tags: '', platform: '', status: 'ready', url: '', notes: '', projectId: '', dur, size: fs.statSync(file).size, addedAt: new Date().toISOString() };
        db.library.unshift(it);
        libThumb(id, file, dur).catch(() => {});
      }
      for (const k of ['title', 'folder', 'tags', 'platform', 'url', 'notes']) if (typeof b[k] === 'string') it[k] = b[k].slice(0, 500);
      if (['draft', 'ready', 'posted'].includes(b.status)) it.status = b.status;
      if (!it.folder) it.folder = 'Unsorted';
      db.libFolders = db.libFolders || [];
      if (it.folder !== 'Unsorted' && !db.libFolders.includes(it.folder)) db.libFolders.push(it.folder);
      save(); return json(res, 200, it);
    }
    if ((m = /^\/api\/lib\/(\w+)$/.exec(p)) && req.method === 'DELETE') { db.library = (db.library || []).filter(x => x.id !== m[1]); save(); return json(res, 200, { ok: true }); }
    if (p === '/api/libfolders' && req.method === 'POST') {
      const b = await readBody(req);
      db.libFolders = (Array.isArray(b.folders) ? b.folders : []).map(x => String(x).trim().slice(0, 40)).filter(x => x && x !== 'Unsorted');
      save(); return json(res, 200, { ok: true });
    }
    if (p === '/api/ideas' && req.method === 'POST') {
      const b = await readBody(req);
      db.ideas = (Array.isArray(b.ideas) ? b.ideas : []).map(i => ({ id: i.id || uid('i_'), week: String(i.week || ''), title: String(i.title || '').slice(0, 200), why: String(i.why || '').slice(0, 500), done: !!i.done })).slice(0, 300);
      save(); return json(res, 200, { ok: true });
    }
    if (p === '/api/ls') return json(res, 200, listDir(u.searchParams.get('path') || '', u.searchParams.get('files') === '1'));
    if (p === '/api/settings' && req.method === 'POST') {
      const b = await readBody(req);
      const s = db.settings;
      if (Array.isArray(b.footageDirs)) s.footageDirs = b.footageDirs.map(x => String(x).trim()).filter(Boolean);
      if (typeof b.musicDir === 'string') s.musicDir = b.musicDir.trim();
      if (typeof b.fontFile === 'string') s.fontFile = b.fontFile.trim();
      if (b.brand && typeof b.brand === 'object') {
        const out = {};
        for (const k of ['name', 'vibe', 'audience', 'contentTypes', 'avoid', 'colors', 'titleStyle', 'captionStyle', 'musicVibe', 'trendFocus', 'hashtags', 'examples', 'platforms']) out[k] = String(b.brand[k] || '').slice(0, 1500);
        out.titleColor = /^#[0-9a-fA-F]{6}$/.test(b.brand.titleColor || '') ? b.brand.titleColor : '#ffffff';
        s.brand = out;
      }
      if (b.quality === '1080' || b.quality === '4k') s.quality = b.quality;
      if (b.secPerClip !== undefined) s.secPerClip = clamp(num(b.secPerClip, 4), 1, 60);
      save(); return json(res, 200, { ok: true });
    }
    if (p === '/api/upload' && req.method === 'POST') {
      const dir = path.join(DATA, 'imports');
      fs.mkdirSync(dir, { recursive: true });
      let name = safeName(u.searchParams.get('name') || 'video.mp4') || 'video.mp4';
      if (!VIDEO_EXT.has(path.extname(name).toLowerCase())) return json(res, 400, { error: 'That is not a video file I know: ' + name });
      let dest = path.join(dir, name), n = 1;
      while (fs.existsSync(dest)) { dest = path.join(dir, path.basename(name, path.extname(name)) + '-' + (n++) + path.extname(name)); }
      await new Promise((resolve, reject) => {
        const w = fs.createWriteStream(dest);
        req.pipe(w); w.on('finish', resolve); w.on('error', reject); req.on('error', reject);
      });
      if (!db.settings.footageDirs.includes(dir)) { db.settings.footageDirs.push(dir); save(); }
      return json(res, 200, { ok: true, file: path.basename(dest) });
    }
    if (p === '/api/scan' && req.method === 'POST') { runScan(); return json(res, 200, { ok: true }); }
    if (p === '/api/scan/status') return json(res, 200, scan);
    if (p === '/api/clip' && req.method === 'POST') {
      const b = await readBody(req);
      const c = db.clips[b.id]; if (!c) return json(res, 404, { error: 'no clip' });
      if (typeof b.tags === 'string') c.tags = b.tags.slice(0, 300);
      save(); return json(res, 200, { ok: true });
    }
    if (p === '/api/tags/bulk' && req.method === 'POST') {
      const b = await readBody(req);
      let n = 0;
      String(b.text || '').split(/\r?\n/).forEach(line => {
        const mm = /^\s*#?(\d+)\s*[:\-.)]\s*(.+)$/.exec(line);
        if (!mm) return;
        const id = db.lastSheet[Number(mm[1]) - 1];
        if (id && db.clips[id]) { db.clips[id].tags = mm[2].trim().slice(0, 300); n++; }
      });
      save(); return json(res, 200, { ok: true, updated: n });
    }
    if (p === '/api/sheet' && req.method === 'POST') {
      const b = await readBody(req);
      try { return json(res, 200, await makeSheet(b.ids || [])); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === '/api/project' && req.method === 'POST') {
      const b = await readBody(req);
      const id = uid('p_');
      let items = Array.isArray(b.items) ? b.items : [];
      db.projects[id] = {
        id, name: safeName(b.name) || 'Untitled project', kind: b.kind || 'long', aspect: b.aspect === '9:16' ? '9:16' : '16:9',
        fit: b.fit || (b.aspect === '9:16' ? 'fill' : 'fit'), items: items.map(cleanItem), title: b.title || '', titleSecs: 3,
        music: { file: '', volume: 0.25 }, vo: { file: '', volume: 1 }, srt: '', caption: '', products: '', notes: [], outputs: [],
        createdAt: new Date().toISOString()
      };
      save(); return json(res, 200, db.projects[id]);
    }
    if ((m = /^\/api\/project\/(\w+)$/.exec(p))) {
      const pr = db.projects[m[1]];
      if (!pr) return json(res, 404, { error: 'no project' });
      if (req.method === 'DELETE') { delete db.projects[m[1]]; save(); return json(res, 200, { ok: true }); }
      if (req.method === 'POST') {
        const b = await readBody(req);
        for (const k of ['name', 'title', 'srt', 'caption', 'products']) if (typeof b[k] === 'string') pr[k] = b[k];
        if (b.aspect === '16:9' || b.aspect === '9:16') pr.aspect = b.aspect;
        if (b.fit === 'fit' || b.fit === 'fill') pr.fit = b.fit;
        if (b.titleSecs !== undefined) pr.titleSecs = clamp(num(b.titleSecs, 3), 1, 10);
        if (b.music) pr.music = { file: String(b.music.file || ''), volume: clamp(num(b.music.volume, 0.25), 0, 2) };
        if (b.vo) pr.vo = { file: String(b.vo.file || ''), volume: clamp(num(b.vo.volume, 1), 0, 3) };
        if (Array.isArray(b.items)) pr.items = b.items.map(cleanItem);
        if (Array.isArray(b.notes)) pr.notes = b.notes.map(n => ({ id: n.id || uid('n_'), at: num(n.at, 0), text: String(n.text || '').slice(0, 500), done: !!n.done }));
        save(); return json(res, 200, pr);
      }
    }
    if ((m = /^\/api\/project\/(\w+)\/render$/.exec(p)) && req.method === 'POST') {
      const pr = db.projects[m[1]];
      if (!pr) return json(res, 404, { error: 'no project' });
      const b = await readBody(req);
      for (const j of jobs.values()) if (j.projectId === pr.id && j.status === 'running') return json(res, 409, { error: 'Already rendering this project.' });
      try { const j = startRender(pr, b.quality === 'final' ? 'final' : 'rough'); return json(res, 200, { id: j.id }); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    if ((m = /^\/api\/job\/(\w+)$/.exec(p))) {
      const j = jobs.get(m[1]);
      if (!j) return json(res, 404, { error: 'no job' });
      if (req.method === 'POST') { if (j.proc) { j.status = 'cancelled'; j.now = 'Stopped'; j.proc.kill(); } return json(res, 200, { ok: true }); }
      return json(res, 200, { id: j.id, status: j.status, pct: j.pct, now: j.now, out: j.out, error: j.error, quality: j.quality });
    }
    if (p === '/api/cover' && req.method === 'POST') {
      const b = await readBody(req);
      const c = db.clips[b.clipId]; if (!c) return json(res, 404, { error: 'no clip' });
      try {
        const file = await makeCover(c, num(b.time, 1), b.text, b.aspect === '9:16' ? '9:16' : '16:9');
        db.covers.unshift({ file, clip: c.name, text: b.text || '', at: new Date().toISOString() }); db.covers = db.covers.slice(0, 60); save();
        return json(res, 200, { file });
      } catch (e) { return json(res, 400, { error: String(e.stderr || e.message).slice(0, 300) }); }
    }
    if (p === '/api/calendar' && req.method === 'POST') {
      const b = await readBody(req);
      const item = { id: b.id || uid('c_'), date: String(b.date || ''), time: String(b.time || '18:00'), platform: String(b.platform || 'YouTube'), title: String(b.title || '').slice(0, 200), projectId: String(b.projectId || ''), caption: String(b.caption || '').slice(0, 2200), status: ['planned', 'approved', 'posted'].includes(b.status) ? b.status : 'planned' };
      if (!/^\d{4}-\d{2}-\d{2}$/.test(item.date)) return json(res, 400, { error: 'Pick a date.' });
      const i = db.calendar.findIndex(x => x.id === item.id);
      if (i >= 0) db.calendar[i] = item; else db.calendar.push(item);
      save(); return json(res, 200, item);
    }
    if ((m = /^\/api\/calendar\/(\w+)$/.exec(p)) && req.method === 'DELETE') { db.calendar = db.calendar.filter(x => x.id !== m[1]); save(); return json(res, 200, { ok: true }); }
    if (p === '/api/stats' && req.method === 'POST') {
      const b = await readBody(req);
      const rows = Array.isArray(b.rows) ? b.rows : [b];
      for (const r of rows) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.date || ''))) continue;
        db.stats.push({ id: uid('s_'), date: r.date, platform: String(r.platform || 'YouTube'), followers: num(r.followers), views: num(r.views), likes: num(r.likes), note: String(r.note || '').slice(0, 200) });
      }
      db.stats.sort((a, b2) => a.date.localeCompare(b2.date)); save(); return json(res, 200, { ok: true });
    }
    if ((m = /^\/api\/stats\/(\w+)$/.exec(p)) && req.method === 'DELETE') { db.stats = db.stats.filter(x => x.id !== m[1]); save(); return json(res, 200, { ok: true }); }
    if (p === '/api/rules' && req.method === 'POST') {
      const b = await readBody(req);
      db.rules = (Array.isArray(b.rules) ? b.rules : []).map(r => ({ id: r.id || uid('r_'), name: String(r.name || 'Rule').slice(0, 60), folder: String(r.folder || ''), tags: String(r.tags || ''), minSec: num(r.minSec, 0), maxSec: num(r.maxSec, 0), orient: ['', 'landscape', 'portrait'].includes(r.orient) ? r.orient : '', from: String(r.from || ''), to: String(r.to || ''), preset: ['montage', 'talking', 'whole'].includes(r.preset) ? r.preset : 'montage' }));
      save(); return json(res, 200, { ok: true });
    }
    return false;
  } catch (e) {
    json(res, 500, { error: String(e.message || e) });
    return true;
  }
}

function cleanItem(it) {
  return { clipId: String(it.clipId), in: Math.max(0, num(it.in, 0)), out: Math.max(0, num(it.out, 0)), speed: clamp(num(it.speed, 1) || 1, 0.25, 8), mute: !!it.mute };
}


return { handle };
};
