import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZES = [16, 32, 48, 128];
const OUT_DIR = path.resolve(import.meta.dirname, '..', 'extension', 'icons');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  const combined = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([lenBuf, combined, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0; // filter None
    rgba.copy(raw, rowOff + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function sdRoundedRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inn = Math.min(Math.max(qx, qy), 0);
  return out + inn - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay || 1)));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function sdArc(px, py, cx, cy, radius, startRad, endRad) {
  const dx = px - cx;
  const dy = py - cy;
  let ang = Math.atan2(dy, dx);
  const mid = (startRad + endRad) * 0.5;
  const half = (endRad - startRad) * 0.5;
  let diff = ang - mid;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  if (Math.abs(diff) <= half) {
    return Math.abs(Math.hypot(dx, dy) - radius);
  }
  const ax = cx + radius * Math.cos(startRad);
  const ay = cy + radius * Math.sin(startRad);
  const bx = cx + radius * Math.cos(endRad);
  const by = cy + radius * Math.sin(endRad);
  return Math.min(Math.hypot(px - ax, py - ay), Math.hypot(px - bx, py - by));
}

function blendOver(dst, r, g, b, a) {
  if (a <= 0) return dst;
  const sa = Math.max(0, Math.min(1, a));
  const da = dst[3];
  const outA = sa + da * (1 - sa);
  if (outA <= 1e-6) return [0, 0, 0, 0];
  return [
    (r * sa + dst[0] * da * (1 - sa)) / outA,
    (g * sa + dst[1] * da * (1 - sa)) / outA,
    (b * sa + dst[2] * da * (1 - sa)) / outA,
    outA,
  ];
}

function sampleIconPixel(nx, ny, size) {
  // Normalized coords in [0, 1], with crisp 1px border relative to target pixel size
  const px = 1 / size;
  const margin = Math.max(0.03, px * 0.6);
  const halfSpan = 0.5 - margin;
  const radius = 0.22;

  const dTile = sdRoundedRect(nx, ny, 0.5, 0.5, halfSpan, halfSpan, radius);
  if (dTile > px * 0.75) return [0, 0, 0, 0];

  const tileAlpha = Math.max(0, Math.min(1, 0.5 - dTile / px));
  // Matte dark titanium #121620
  let col = [18, 22, 32, tileAlpha];

  // Subtle 1px inner border #252d3d
  const borderWidth = Math.max(px * 1.0, 0.025);
  const dBorder = Math.abs(dTile + borderWidth * 0.5) - borderWidth * 0.5;
  if (dBorder < px) {
    const ba = Math.max(0, Math.min(1, 0.5 - dBorder / px)) * tileAlpha;
    col = blendOver(col, 37, 45, 61, ba);
  }

  // Dual-arc geometric bridge glyph (matte, zero glow):
  // Upper primary arch (#eef1f7) spanning across center
  const strokeMain = Math.max(px * 1.35, 0.068);
  const dUpperArc = sdArc(nx, ny, 0.5, 0.66, 0.31, -Math.PI * 0.84, -Math.PI * 0.16) - strokeMain * 0.5;

  // Lower sapphire bridge span / counter-arc (#3b82f6)
  const strokeAccent = Math.max(px * 1.25, 0.058);
  const dLowerArc = sdArc(nx, ny, 0.5, 0.33, 0.31, Math.PI * 0.17, Math.PI * 0.83) - strokeAccent * 0.5;

  // Crisp bridge horizon crossbar connecting the twin arcs (#eef1f7 subtle inner bar)
  const dCross = sdSegment(nx, ny, 0.25, 0.5, 0.75, 0.5) - Math.max(px * 1.0, 0.042) * 0.5;

  // Twin anchor nodes at left and right bridge piers (#3b82f6 & #eef1f7)
  const nodeR = Math.max(px * 1.15, 0.054);
  const dLeftNode = Math.hypot(nx - 0.24, ny - 0.5) - nodeR;
  const dRightNode = Math.hypot(nx - 0.76, ny - 0.5) - nodeR;

  const paintSdf = (dist, rgb) => {
    if (dist < px) {
      const a = Math.max(0, Math.min(1, 0.5 - dist / px)) * tileAlpha;
      col = blendOver(col, rgb[0], rgb[1], rgb[2], a);
    }
  };

  paintSdf(dLowerArc, [59, 130, 246]); // #3b82f6
  paintSdf(dCross, [148, 163, 184]); // #94a3b8 muted slate bridge deck
  paintSdf(dUpperArc, [238, 241, 247]); // #eef1f7
  paintSdf(dLeftNode, [238, 241, 247]); // #eef1f7
  paintSdf(dRightNode, [59, 130, 246]); // #3b82f6

  return col;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const ss = 4;
  const invSs2 = 1 / (ss * ss);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const nx = (x + (sx + 0.5) / ss) / size;
          const ny = (y + (sy + 0.5) / ss) / size;
          const s = sampleIconPixel(nx, ny, size);
          r += s[0] * s[3];
          g += s[1] * s[3];
          b += s[2] * s[3];
          a += s[3];
        }
      }
      const outA = a * invSs2;
      const idx = (y * size + x) * 4;
      if (outA > 1e-6) {
        rgba[idx] = Math.round(Math.max(0, Math.min(255, r / a)));
        rgba[idx + 1] = Math.round(Math.max(0, Math.min(255, g / a)));
        rgba[idx + 2] = Math.round(Math.max(0, Math.min(255, b / a)));
        rgba[idx + 3] = Math.round(Math.max(0, Math.min(255, outA * 255)));
      }
    }
  }
  return encodePng(size, size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const outPath = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(outPath, renderIcon(size));
  console.log(`Generated ${outPath} (${size}x${size})`);
}
