#!/usr/bin/env node
/**
 * Generates the extension icons as real PNG files with zero dependencies:
 * signed-distance shapes + analytic anti-aliasing + zlib deflate.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const OUT_DIR = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'extension', 'icons');
const SIZES = [16, 32, 48, 128];

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
}

function blend(px, w, x, y, rgb, alpha) {
  if (alpha <= 0) return;
  const i = (y * w + x) * 4;
  const sa = Math.min(1, alpha);
  const da = px[i + 3] / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  for (let c = 0; c < 3; c++) {
    px[i + c] = Math.round((rgb[c] * sa + px[i + c] * da * (1 - sa)) / outA);
  }
  px[i + 3] = Math.round(outA * 255);
}

function drawIcon(size) {
  const px = new Uint8Array(size * size * 4);
  const s = size;
  const cx = s / 2;
  const cy = s / 2;
  const radius = s * 0.235;

  // Body with a vertical gradient and a soft cyan rim.
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const d = sdRoundRect(x + 0.5, y + 0.5, cx, cy, cx, cy, radius);
      const cov = Math.max(0, Math.min(1, 0.5 - d));
      if (cov > 0) {
        const t = y / (s - 1);
        const rgb = [
          Math.round(20 + (10 - 20) * t),
          Math.round(38 + (18 - 38) * t),
          Math.round(62 + (32 - 62) * t)
        ];
        blend(px, s, x, y, rgb, cov);
      }
      if (d <= 0 && d > -Math.max(1, s * 0.035)) {
        blend(px, s, x, y, [56, 189, 248], 0.5 * Math.min(1, (d + Math.max(1, s * 0.035)) / 1.2));
      }
    }
  }

  // Prompt chevron ">".
  const stroke = Math.max(1.2, s * 0.075);
  const chevX = s * 0.26;
  const chevY = s * 0.5;
  const chevR = s * 0.11;
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const pxx = x + 0.5;
      const pyy = y + 0.5;
      // two segments: (chevX, chevY-chevR) -> (chevX+chevR*0.8, chevY) -> (chevX, chevY+chevR)
      const seg1 = distToSegment(pxx, pyy, chevX, chevY - chevR, chevX + chevR * 0.85, chevY);
      const seg2 = distToSegment(pxx, pyy, chevX + chevR * 0.85, chevY, chevX, chevY + chevR);
      const d = Math.min(seg1, seg2) - stroke / 2;
      const cov = Math.max(0, Math.min(1, 0.5 - d));
      if (cov > 0) blend(px, s, x, y, [125, 211, 252], cov);
    }
  }

  // Two bars, like lines of output.
  const bars = [
    { y: 0.40, w: 0.30, a: 0.95, rgb: [226, 232, 240] },
    { y: 0.56, w: 0.22, a: 0.85, rgb: [148, 197, 230] },
    { y: 0.72, w: 0.14, a: 0.7, rgb: [120, 145, 175] }
  ];
  for (const bar of bars) {
    const bh = Math.max(1.4, s * 0.075);
    const bw = s * bar.w;
    const bx = s * 0.52 + bw / 2;
    const by = s * bar.y + bh / 2;
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        const d = sdRoundRect(x + 0.5, y + 0.5, bx, by, bw / 2, bh / 2, bh / 2);
        const cov = Math.max(0, Math.min(1, 0.5 - d));
        if (cov > 0) blend(px, s, x, y, bar.rgb, cov * bar.a);
      }
    }
  }

  return encodePng(s, s, px);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const file = path.join(OUT_DIR, `icon${size}.png`);
  fs.writeFileSync(file, drawIcon(size));
  process.stdout.write(`wrote ${path.relative(process.cwd(), file)} (${size}x${size})\n`);
}
