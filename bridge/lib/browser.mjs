/**
 * Launching the browser so the extension is already there.
 *
 * Chrome loads an unpacked extension without any clicks when it is started with
 * `--load-extension=<dir>`. The flag only applies to a fresh browser process —
 * if Chrome is already running, the running instance just opens the URL and the
 * flag is ignored. So: try the flag when we can, and say so plainly when we
 * cannot.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

function candidates() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
    const out = [];
    for (const root of roots) {
      out.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      out.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      out.push(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
    }
    return out;
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    ];
  }
  return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
}

export function findBrowser() {
  if (process.env.BROWSER_AGENT_BROWSER) return process.env.BROWSER_AGENT_BROWSER;
  return candidates().find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  }) || '';
}

export function browserRunning() {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/fi', 'imagename eq chrome.exe'], { encoding: 'utf8' });
      if (/chrome\.exe/i.test(out)) return true;
      const edge = execFileSync('tasklist', ['/fi', 'imagename eq msedge.exe'], { encoding: 'utf8' });
      return /msedge\.exe/i.test(edge);
    }
    const out = execFileSync('ps', ['-A', '-o', 'comm='], { encoding: 'utf8' });
    return /(google-chrome|chromium|msedge|brave)/i.test(out);
  } catch {
    return false;
  }
}

function spawnDetached(cmd, args) {
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

/**
 * Returns how the browser was opened: 'extension' (loaded with the flag),
 * 'tab' (plain URL — the extension must already be installed) or 'manual'.
 */
export function open(target, { extensionDir = '' } = {}) {
  const ext = extensionDir && fs.existsSync(path.join(extensionDir, 'manifest.json')) ? extensionDir : '';

  if (ext && !browserRunning()) {
    const bin = findBrowser();
    if (bin) {
      spawnDetached(bin, [`--load-extension=${ext}`, target]);
      return 'extension';
    }
  }

  if (process.platform === 'win32') {
    spawnDetached('cmd', ['/c', 'start', '', target]);
    return 'tab';
  }
  if (process.platform === 'darwin') {
    spawnDetached('open', [target]);
    return 'tab';
  }
  spawnDetached('xdg-open', [target]);
  return 'tab';
}
