/* Offscreen document: the two jobs that need a DOM without a tab —
 * playing notification sounds and encoding session GIFs.
 *
 * Message contract (from the service worker):
 *   {type: 'OH_OFFSCREEN', target: 'offscreen', kind: 'play-sound', name: 'done'|'attention'}
 *   {type: 'OH_OFFSCREEN', target: 'offscreen', kind: 'gif-encode', frames: [dataUrl], delay, filename}
 */
const SOUNDS = { done: 'sounds/done.wav', attention: 'sounds/attention.wav' };

function playSound(name) {
  const url = chrome.runtime.getURL(SOUNDS[name] || SOUNDS.done);
  const audio = new Audio(url);
  audio.volume = 0.6;
  return audio.play().then(() => undefined);
}

function loadFrame(dataUrl, width, height) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
      // Stretch-to-fit: the logical screen of a GIF is fixed, viewports drift.
      ctx.drawImage(img, 0, 0, width, height);
      resolve(canvas);
    };
    img.onerror = () => reject(new Error('кадр не загрузился'));
    img.src = dataUrl;
  });
}

async function encodeGif(frames, delay, filename) {
  if (!Array.isArray(frames) || frames.length < 2) {
    throw new Error('нужно минимум два кадра');
  }
  // Uniform size from the first frame, capped at 640px on the long side.
  const first = new Image();
  first.src = frames[0];
  await new Promise((res, rej) => { first.onload = res; first.onerror = rej; });
  const scale = Math.min(1, 640 / Math.max(first.width, first.height));
  const width = Math.max(2, Math.round(first.width * scale) & ~1);
  const height = Math.max(2, Math.round(first.height * scale) & ~1);

  const gif = new GIF({
    workers: 2,
    quality: 8,
    width,
    height,
    repeat: 0,
    workerScript: chrome.runtime.getURL('vendor/gif.worker.js')
  });
  for (const frame of frames) {
    const canvas = await loadFrame(frame, width, height);
    gif.addFrame(canvas.getContext('2d'), { copy: true, delay });
  }

  const blob = await new Promise((resolve, reject) => {
    gif.on('finished', resolve);
    gif.on('abort', () => reject(new Error('кодирование прервано')));
    gif.render();
  });

  // Offscreen documents have no chrome.downloads — hand the GIF back as a data
  // URL and let the service worker (which has the Downloads API) save it.
  const dataUrl = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('не удалось прочитать GIF'));
    fr.readAsDataURL(blob);
  });
  const name = filename || ('browser-agent-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.gif');
  return { savedAs: name, dataUrl, bytes: blob.size, frames: frames.length, width, height };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'OH_OFFSCREEN' || msg.target !== 'offscreen') return false;

  if (msg.kind === 'play-sound') {
    playSound(msg.name)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  if (msg.kind === 'gif-encode') {
    encodeGif(msg.frames, msg.delay || 700, msg.filename)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  return false;
});
