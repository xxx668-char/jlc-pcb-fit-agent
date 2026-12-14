import { writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';

const navy = [15, 23, 42], magenta = [255, 0, 255], gold = [229, 192, 123];
const red = [255, 51, 51], blue = [59, 130, 246];

// Distances in the brand mark's 28 × 28 viewBox. Rasterize each size directly.
function trace(points) {
  const segments = points.slice(1).map(([x, y], i) => {
    const [a, b] = points[i], dx = x - a, dy = y - b;
    return (u, v) => {
      const t = Math.max(0, Math.min(1, ((u - a) * dx + (v - b) * dy) / (dx * dx + dy * dy)));
      return (u - a - t * dx) ** 2 + (v - b - t * dy) ** 2 <= 1;
    };
  });
  return (x, y) => segments.some(hit => hit(x, y));
}
const top = trace([[7, 18], [12, 13], [17, 13], [21, 9]]);
const bottom = trace([[7, 10], [11, 10], [15, 17], [21, 17]]);

function sample(x, y) {
  const dx = Math.max(0, Math.abs(x - 14) - 6.5);
  const dy = Math.max(0, Math.abs(y - 14) - 6.5);
  const d2 = dx * dx + dy * dy;
  if (d2 > 5.9 ** 2) return null;
  if (d2 >= 4.1 ** 2) return magenta;
  if ((x - 7) ** 2 + (y - 18) ** 2 <= 4 || (x - 21) ** 2 + (y - 9) ** 2 <= 4) return gold;
  if (bottom(x, y)) return blue;
  return top(x, y) ? red : navy;
}

function chunk(type, data) {
  const block = Buffer.alloc(data.length + 12);
  block.writeUInt32BE(data.length);
  block.write(type, 4, 'ascii');
  data.copy(block, 8);
  block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
  return block;
}

function png(size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header.set([8, 6], 8); // RGBA8
  const pixels = Buffer.alloc((4 * size + 1) * size);
  const n = 8, step = 28 / (size * n);
  let offset = 0;
  for (let y = 0; y < size; y++) {
    offset++; // filter 0
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, hits = 0;
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const color = sample((x * n + i + 0.5) * step, (y * n + j + 0.5) * step);
        if (color) {
          r += color[0]; g += color[1]; b += color[2]; hits++;
        }
      }
      if (hits) pixels.set([Math.round(r / hits), Math.round(g / hits), Math.round(b / hits),
        Math.round(255 * hits / (n * n))], offset);
      offset += 4;
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const sizes = [256, 48, 32, 16];
const frames = sizes.map(png);
const directory = Buffer.alloc(6 + 16 * frames.length);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(frames.length, 4);
let offset = directory.length;
for (const [i, frame] of frames.entries()) {
  const entry = 6 + i * 16;
  const dimension = sizes[i] % 256;
  directory.set([dimension, dimension, 0, 0, 1, 0, 32, 0], entry);
  directory.writeUInt32LE(frame.length, entry + 8);
  directory.writeUInt32LE(offset, entry + 12);
  offset += frame.length;
}
writeFileSync(new URL('icon.png', import.meta.url), frames[0]);
writeFileSync(new URL('icon.ico', import.meta.url), Buffer.concat([directory, ...frames]));
