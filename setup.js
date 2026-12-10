'use strict';
// Run once: node setup.js
// Makes a "Drop Room" icon on your Desktop. Double click it to start the app.
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const root = __dirname;
const server = path.join(root, 'server.js');
console.log('\nSetting up Drop Room...\n');

function check(cmd, label) {
  return new Promise(resolve => execFile(cmd, ['-version'], { windowsHide: true }, err => {
    console.log((err ? 'MISSING  ' : 'OK       ') + label);
    resolve(!err);
  }));
}

(async () => {
  const f = await check('ffmpeg', 'ffmpeg (needed to edit videos)');
  if (!f) console.log('\nffmpeg is not installed yet. In Terminal run:  winget install Gyan.FFmpeg\nThen close Terminal, open it again, and run this setup again.\n');

  if (process.platform === 'win32') {
    const q = s => String(s).replace(/'/g, "''");
    const ps = `
$desk = [Environment]::GetFolderPath('Desktop');
$ws = New-Object -ComObject WScript.Shell;
$lnk = $ws.CreateShortcut((Join-Path $desk 'Drop Room.lnk'));
$lnk.TargetPath = '${q(process.execPath)}';
$lnk.Arguments = '"${q(server)}"';
$lnk.WorkingDirectory = '${q(root)}';
$lnk.Description = 'Start Drop Room';
$lnk.Save();
Write-Output (Join-Path $desk 'Drop Room.lnk')`;
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true }, (err, out, se) => {
      if (err) {
        console.log('\nI could not make the Desktop icon. You can still start the app:');
        console.log('Open this folder, click the address bar, type cmd, press Enter, then type:  node server.js\n');
        return;
      }
      console.log('\nDone. A "Drop Room" icon is now on your Desktop.');
      console.log('Double click it to start. A black window opens and your browser opens Drop Room.');
      console.log('Keep the black window open while you work. Close it to stop the app.\n');
    });
  } else {
    console.log('\nDone. Start the app with:  node server.js\n');
  }
})();
