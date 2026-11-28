/**
 * Getting a public https address without asking the user for anything: if a
 * tunnel binary is already installed, run it and read the address it prints.
 * Nothing is downloaded or installed here.
 */
import { spawn, execFileSync } from 'node:child_process';

const CANDIDATES = [
  { bin: 'cloudpub', args: (port) => [String(port)] },
  { bin: 'ngrok', args: (port) => ['http', String(port), '--log', 'stdout', '--log-format', 'logfmt'] },
  { bin: 'lt', args: (port) => ['--port', String(port)] },
  { bin: 'localtunnel', args: (port) => ['--port', String(port)] }
];

const URL_RE = /https:\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?::\d+)?/i;

/** Pulls the first public https URL out of a line of tunnel output. */
export function parseTunnelUrl(line) {
  const text = String(line || '');
  if (/127\.0\.0\.1|localhost/.test(text)) return '';
  const match = text.match(URL_RE);
  return match ? match[0].replace(/\/+$/, '') : '';
}

function which(bin) {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(cmd, [bin], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts the first available tunnel and resolves with its public URL.
 * Resolves with '' when nothing is installed or nothing answers in time.
 */
export function startTunnel(port, { timeoutMs = 12000, onLine } = {}) {
  const found = CANDIDATES.find((c) => which(c.bin));
  if (!found) return Promise.resolve({ url: '', bin: '', reason: 'no tunnel binary' });

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(found.bin, found.args(port), { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve({ url: '', bin: found.bin, reason: 'spawn failed' });
      return;
    }

    let settled = false;
    const finish = (url, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!url && child) child.kill();
      resolve({ url, bin: found.bin, reason });
    };

    const timer = setTimeout(() => finish('', 'timeout'), timeoutMs);

    const watch = (chunk) => {
      const text = String(chunk);
      if (onLine) onLine(text);
      for (const line of text.split('\n')) {
        const url = parseTunnelUrl(line);
        if (url) {
          finish(url, 'ok');
          return;
        }
      }
    };

    child.stdout.on('data', watch);
    child.stderr.on('data', watch);
    child.on('error', () => finish('', 'spawn failed'));
    child.on('exit', (code) => finish('', `exited ${code}`));
  });
}
