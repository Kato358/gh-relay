// Generate assets/favicon.ico (multi-size 16x16 + 32x32 PNG-in-ICO) matching
// the gh-relay SVG mark, using only Node built-ins.

import { writeFile, mkdir } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';

const BG = [0x14, 0x16, 0x1b, 0xff];      // #14161b
const ACCENT = [0xff, 0xd4, 0x3b, 0xff];  // #ffd43b (marker yellow)
const LIGHT = [0xec, 0xed, 0xea, 0xff];   // #ecedea

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function renderMarkPng(size) {
  const scale = size / 32;
  const raw = new Uint8Array(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 4);
    raw[row] = 0; // PNG filter type: None
    const sy = y / scale;
    for (let x = 0; x < size; x++) {
      const sx = x / scale;
      let color = BG;
      if (sy >= 13 && sy < 19) {
        if (sx >= 6 && sx < 18) color = ACCENT;
        else if (sx >= 20 && sx < 26) color = LIGHT;
      }
      const p = row + 1 + x * 4;
      raw[p] = color[0];
      raw[p + 1] = color[1];
      raw[p + 2] = color[2];
      raw[p + 3] = color[3];
    }
  }

  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, size);
  iv.setUint32(4, size);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = deflateSync(raw, { level: 9 });
  const parts = [
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

function buildIco(sizes) {
  const images = sizes.map((size) => ({ size, png: renderMarkPng(size) }));
  const headerSize = 6 + images.length * 16;
  const totalSize = headerSize + images.reduce((n, img) => n + img.png.length, 0);
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // ICONDIR header: reserved=0, type=1 (ICO), count=images.length
  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true);
  view.setUint16(4, images.length, true);

  let dataOffset = headerSize;
  images.forEach((img, i) => {
    const entry = 6 + i * 16;
    out[entry] = img.size === 256 ? 0 : img.size;
    out[entry + 1] = img.size === 256 ? 0 : img.size;
    out[entry + 2] = 0; // color palette count
    out[entry + 3] = 0; // reserved
    view.setUint16(entry + 4, 1, true); // color planes
    view.setUint16(entry + 6, 32, true); // bits per pixel
    view.setUint32(entry + 8, img.png.length, true);
    view.setUint32(entry + 12, dataOffset, true);
    out.set(img.png, dataOffset);
    dataOffset += img.png.length;
  });
  return out;
}

await mkdir('assets', { recursive: true });
const ico = buildIco([16, 32]);
await writeFile('assets/favicon.ico', ico);
console.log(`assets/favicon.ico  ${ico.length} bytes (16x16 + 32x32)`);
