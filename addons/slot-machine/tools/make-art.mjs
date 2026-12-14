// Draws the ticket item picture and the two pack icons.
// No packages needed: Node's own zlib writes the PNG.
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

const table = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** Turns raw RGBA bytes into a PNG file. */
export function writePng(file, width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bits per channel
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // no filter
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, png);
  return png.length;
}

const gold = [242, 194, 51];
const dark = [90, 40, 26];
const red = [192, 57, 43];
const black = [26, 22, 22];

const put = (buf, size, x, y, [r, g, b, a = 255]) => {
  const i = (y * size + x) * 4;
  buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
};

// Ticket: 16x16, gold with a dark edge, a red stripe and a black seven.
const W16 = 16;
const ticket = Buffer.alloc(W16 * W16 * 4, 0);
for (let y = 0; y < 16; y += 1) {
  for (let x = 0; x < 16; x += 1) {
    const edge = x === 0 || y === 0 || x === 15 || y === 15;
    const notch = (y === 0 || y === 15) && x > 5 && x < 10;
    if (edge) put(ticket, 16, x, y, dark);
    else if (notch) put(ticket, 16, x, y, [0, 0, 0, 0]);
    else put(ticket, 16, x, y, gold);
  }
}
for (let y = 3; y < 13; y += 1) { put(ticket, 16, 2, y, red); put(ticket, 16, 3, y, red); }
for (let x = 7; x < 12; x += 1) put(ticket, 16, x, 4, black);
for (let y = 5; y < 8; y += 1) put(ticket, 16, 11, y, black);
put(ticket, 16, 9, 8, black); put(ticket, 16, 10, 8, black);
put(ticket, 16, 8, 9, black); put(ticket, 16, 8, 10, black);
put(ticket, 16, 7, 11, black); put(ticket, 16, 7, 12, black);
writePng('RP/textures/items/slot_token.png', 16, 16, ticket);

// Pack icon: 128x128, a dark card with three reels.
const S = 128;
const icon = Buffer.alloc(S * S * 4);
for (let y = 0; y < S; y += 1) {
  for (let x = 0; x < S; x += 1) {
    const i = (y * S + x) * 4;
    const glow = Math.max(0, 1 - Math.hypot(x - 64, y - 46) / 110);
    icon[i] = Math.round(26 + glow * 120);
    icon[i + 1] = Math.round(16 + glow * 34);
    icon[i + 2] = Math.round(20 + glow * 20);
    icon[i + 3] = 255;
  }
}
const rect = (x0, y0, w, h, [r, g, b]) => {
  for (let y = y0; y < y0 + h; y += 1) {
    for (let x = x0; x < x0 + w; x += 1) {
      if (x < 0 || y < 0 || x >= S || y >= S) continue;
      const i = (y * S + x) * 4;
      icon[i] = r; icon[i + 1] = g; icon[i + 2] = b; icon[i + 3] = 255;
    }
  }
};
rect(10, 24, 108, 80, gold);
rect(14, 28, 100, 72, dark);
for (let k = 0; k < 3; k += 1) {
  const x = 24 + k * 28;
  rect(x, 38, 22, 52, black);
  rect(x + 3, 44, 16, 16, gold);
  rect(x + 3, 66, 16, 16, red);
}
rect(10, 24, 108, 4, [255, 226, 128]);
writePng('BP/pack_icon.png', S, S, icon);
writePng('RP/pack_icon.png', S, S, icon);
console.log('art done');
