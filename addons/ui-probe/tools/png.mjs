// Writes every PNG the probe pack needs. No external package.
// Run: node tools/png.mjs
import fs from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

const ROOT = path.resolve(import.meta.dirname, "..");

const crcTable = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = -1;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function png(width, height, pixel) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      const at = row + 1 + x * 3;
      raw[at] = r;
      raw[at + 1] = g;
      raw[at + 2] = b;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function write(relative, buffer) {
  const full = path.join(ROOT, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buffer);
  console.log(`${relative} ${buffer.length} bytes`);
}

// The item icon: a dark tile with a small screen on it.
write(
  "RP/textures/items/probe_item.png",
  png(16, 16, (x, y) => {
    if (x === 0 || y === 0 || x === 15 || y === 15) return [20, 20, 24];
    if (x >= 3 && x <= 12 && y >= 3 && y <= 10) {
      if (x === 3 || y === 3 || x === 12 || y === 10) return [90, 220, 220];
      return [30, 60, 70];
    }
    if (y === 12 || y === 13) return [200, 200, 210];
    return [45, 45, 52];
  }),
);

// The custom button icon: a green diamond, easy to spot on a button.
write(
  "RP/textures/ui_probe/icon_a.png",
  png(16, 16, (x, y) => {
    const d = Math.abs(x - 7.5) + Math.abs(y - 7.5);
    if (d <= 3) return [120, 255, 130];
    if (d <= 4) return [30, 120, 40];
    return [12, 12, 14];
  }),
);

// Four images for the size test. Each size has its own colour, so the player can
// tell which one is open. A gradient gives the client real pixels to decode.
const SIZES = [
  { size: 16, name: "img_16", colour: [220, 60, 60] },
  { size: 64, name: "img_64", colour: [230, 150, 40] },
  { size: 256, name: "img_256", colour: [60, 200, 90] },
  { size: 1024, name: "img_1024", colour: [70, 130, 240] },
];
for (const { size, name, colour } of SIZES) {
  write(
    `RP/textures/ui_probe/${name}.png`,
    png(size, size, (x, y) => {
      const light = 0.45 + 0.55 * (x / size);
      const band = (y % Math.max(2, Math.floor(size / 8))) === 0 ? 0.65 : 1;
      return colour.map((channel) => Math.round(Math.min(255, channel * light * band)));
    }),
  );
}
