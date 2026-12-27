/**
 * Minimal deterministic rasterizer + PNG encoder for the
 * representation render. No image dependency: hollow has no pixels
 * of its own, so the render is drawn from layout boxes with a
 * built-in 5x7 bitmap font and encoded with node's zlib. Same
 * input, same bytes, on every instance.
 */

import { deflateSync } from 'zlib';

export interface Rgba { r: number; g: number; b: number; a: number }

export function rgba(r: number, g: number, b: number, a = 255): Rgba {
  return { r, g, b, a };
}

// ─── 5x7 bitmap font, ASCII printable ────────────────────────────────────────
// Each glyph is 7 rows of 5 columns. Characters outside the set
// render as '?' so text stays visible instead of silently dropping.

const FONT: Record<string, string[]> = {
  ' ': ['     ', '     ', '     ', '     ', '     ', '     ', '     '],
  '!': ['  #  ', '  #  ', '  #  ', '  #  ', '  #  ', '     ', '  #  '],
  '"': [' # # ', ' # # ', ' # # ', '     ', '     ', '     ', '     '],
  '#': [' # # ', ' # # ', '#####', ' # # ', '#####', ' # # ', ' # # '],
  '$': ['  #  ', ' ####', '# # #', ' ### ', '  # #', '#### ', '  #  '],
  '%': ['##   ', '##  #', '    #', '   # ', '  #  ', ' #   ', '#  ##'],
  '&': [' ##  ', '#  # ', '#  # ', ' #   ', '# # #', '#  # ', ' ## #'],
  "'": ['  #  ', '  #  ', ' #   ', '     ', '     ', '     ', '     '],
  '(': ['   # ', '  #  ', ' #   ', ' #   ', ' #   ', '  #  ', '   # '],
  ')': [' #   ', '  #  ', '   # ', '   # ', '   # ', '  #  ', ' #   '],
  '*': ['     ', ' # # ', '  #  ', '#####', '  #  ', ' # # ', '     '],
  '+': ['     ', '  #  ', '  #  ', '#####', '  #  ', '  #  ', '     '],
  ',': ['     ', '     ', '     ', '     ', '     ', '  #  ', ' #   '],
  '-': ['     ', '     ', '     ', '#####', '     ', '     ', '     '],
  '.': ['     ', '     ', '     ', '     ', '     ', '     ', '  #  '],
  '/': ['    #', '    #', '   # ', '  #  ', ' #   ', '#    ', '#    '],
  '0': [' ### ', '#  ##', '# # #', '# # #', '##  #', '#   #', ' ### '],
  '1': ['  #  ', ' ##  ', '  #  ', '  #  ', '  #  ', '  #  ', '#####'],
  '2': [' ### ', '#   #', '    #', '   # ', '  #  ', ' #   ', '#####'],
  '3': ['#####', '   # ', '  #  ', '   # ', '    #', '#   #', ' ### '],
  '4': ['   # ', '  ## ', ' # # ', '#  # ', '#####', '   # ', '   # '],
  '5': ['#####', '#    ', '#### ', '    #', '    #', '#   #', ' ### '],
  '6': ['  #  ', ' #   ', '#    ', '#### ', '#   #', '#   #', ' ### '],
  '7': ['#####', '    #', '   # ', '  #  ', '  #  ', '  #  ', '  #  '],
  '8': [' ### ', '#   #', '#   #', ' ### ', '#   #', '#   #', ' ### '],
  '9': [' ### ', '#   #', '#   #', ' ####', '    #', '   # ', '  #  '],
  ':': ['     ', '  #  ', '     ', '     ', '     ', '  #  ', '     '],
  ';': ['     ', '  #  ', '     ', '     ', '     ', '  #  ', ' #   '],
  '<': ['   # ', '  #  ', ' #   ', '#    ', ' #   ', '  #  ', '   # '],
  '=': ['     ', '     ', '#####', '     ', '#####', '     ', '     '],
  '>': [' #   ', '  #  ', '   # ', '    #', '   # ', '  #  ', ' #   '],
  '?': [' ### ', '#   #', '    #', '   # ', '  #  ', '     ', '  #  '],
  '@': [' ### ', '#   #', '# ###', '# # #', '# ###', '#    ', ' ### '],
  'A': [' ### ', '#   #', '#   #', '#####', '#   #', '#   #', '#   #'],
  'B': ['#### ', '#   #', '#   #', '#### ', '#   #', '#   #', '#### '],
  'C': [' ### ', '#   #', '#    ', '#    ', '#    ', '#   #', ' ### '],
  'D': ['###  ', '#  # ', '#   #', '#   #', '#   #', '#  # ', '###  '],
  'E': ['#####', '#    ', '#    ', '#### ', '#    ', '#    ', '#####'],
  'F': ['#####', '#    ', '#    ', '#### ', '#    ', '#    ', '#    '],
  'G': [' ### ', '#   #', '#    ', '#  ##', '#   #', '#   #', ' ####'],
  'H': ['#   #', '#   #', '#   #', '#####', '#   #', '#   #', '#   #'],
  'I': [' ### ', '  #  ', '  #  ', '  #  ', '  #  ', '  #  ', ' ### '],
  'J': ['#####', '    #', '    #', '    #', '    #', '#   #', ' ### '],
  'K': ['#   #', '#  # ', '# #  ', '##   ', '# #  ', '#  # ', '#   #'],
  'L': ['#    ', '#    ', '#    ', '#    ', '#    ', '#    ', '#####'],
  'M': ['#   #', '## ##', '# # #', '# # #', '#   #', '#   #', '#   #'],
  'N': ['#   #', '#   #', '##  #', '# # #', '#  ##', '#   #', '#   #'],
  'O': [' ### ', '#   #', '#   #', '#   #', '#   #', '#   #', ' ### '],
  'P': ['#### ', '#   #', '#   #', '#### ', '#    ', '#    ', '#    '],
  'Q': [' ### ', '#   #', '#   #', '#   #', '# # #', '#  # ', ' ## #'],
  'R': ['#### ', '#   #', '#   #', '#### ', '# #  ', '#  # ', '#   #'],
  'S': [' ####', '#    ', '#    ', ' ### ', '    #', '    #', '#### '],
  'T': ['#####', '  #  ', '  #  ', '  #  ', '  #  ', '  #  ', '  #  '],
  'U': ['#   #', '#   #', '#   #', '#   #', '#   #', '#   #', ' ### '],
  'V': ['#   #', '#   #', '#   #', '#   #', '#   #', ' # # ', '  #  '],
  'W': ['#   #', '#   #', '#   #', '# # #', '# # #', '# # #', ' # # '],
  'X': ['#   #', ' # # ', '  #  ', '  #  ', '  #  ', ' # # ', '#   #'],
  'Y': ['#   #', '#   #', ' # # ', '  #  ', '  #  ', '  #  ', '  #  '],
  'Z': ['#####', '    #', '   # ', '  #  ', ' #   ', '#    ', '#####'],
  '[': ['  ###', '  #  ', '  #  ', '  #  ', '  #  ', '  #  ', '  ###'],
  '\\': ['#    ', '#    ', ' #   ', '  #  ', '   # ', '    #', '    #'],
  ']': ['###  ', '  #  ', '  #  ', '  #  ', '  #  ', '  #  ', '###  '],
  '^': ['  #  ', ' # # ', '     ', '     ', '     ', '     ', '     '],
  '_': ['     ', '     ', '     ', '     ', '     ', '     ', '#####'],
  '`': ['  #  ', '  #  ', '   # ', '     ', '     ', '     ', '     '],
  'a': ['     ', '     ', ' ####', '    #', ' ####', '#   #', ' ####'],
  'b': ['#    ', '#    ', '#### ', '#   #', '#   #', '#   #', '#### '],
  'c': ['     ', '     ', ' ### ', '#    ', '#    ', '#    ', ' ### '],
  'd': ['    #', '    #', ' ####', '#   #', '#   #', '#   #', ' ####'],
  'e': ['     ', '     ', ' ### ', '#   #', '#####', '#    ', ' ### '],
  'f': ['  ## ', ' #   ', ' #   ', '#### ', ' #   ', ' #   ', ' #   '],
  'g': ['     ', ' ####', '#   #', '#   #', ' ####', '    #', ' ### '],
  'h': ['#    ', '#    ', '#### ', '#   #', '#   #', '#   #', '#   #'],
  'i': ['  #  ', '     ', ' ##  ', '  #  ', '  #  ', '  #  ', ' ### '],
  'j': ['    #', '     ', '   ##', '    #', '    #', '#   #', ' ### '],
  'k': ['#    ', '#    ', '#  # ', '# #  ', '##   ', '# #  ', '#  # '],
  'l': ['##   ', ' #   ', ' #   ', ' #   ', ' #   ', ' #   ', '###  '],
  'm': ['     ', '     ', '## # ', '# # #', '# # #', '# # #', '# # #'],
  'n': ['     ', '     ', '#### ', '#   #', '#   #', '#   #', '#   #'],
  'o': ['     ', '     ', ' ### ', '#   #', '#   #', '#   #', ' ### '],
  'p': ['     ', '     ', '#### ', '#   #', '#   #', '#### ', '#    '],
  'q': ['     ', '     ', ' ####', '#   #', '#   #', ' ####', '    #'],
  'r': ['     ', '     ', '# ## ', '##  #', '#    ', '#    ', '#    '],
  's': ['     ', '     ', ' ####', '#    ', ' ### ', '    #', '#### '],
  't': [' #   ', ' #   ', '#### ', ' #   ', ' #   ', ' #  #', '  #  '],
  'u': ['     ', '     ', '#   #', '#   #', '#   #', '#  ##', ' ## #'],
  'v': ['     ', '     ', '#   #', '#   #', '#   #', ' # # ', '  #  '],
  'w': ['     ', '     ', '#   #', '# # #', '# # #', '# # #', ' # # '],
  'x': ['     ', '     ', '#   #', ' # # ', '  #  ', ' # # ', '#   #'],
  'y': ['     ', '     ', '#   #', '#   #', '#   #', ' ####', '    #'],
  'z': ['     ', '     ', '#####', '   # ', '  #  ', ' #   ', '#####'],
  '{': ['   ##', '  #  ', '  #  ', '##   ', '  #  ', '  #  ', '   ##'],
  '|': ['  #  ', '  #  ', '  #  ', '  #  ', '  #  ', '  #  ', '  #  '],
  '}': ['##   ', '  #  ', '  #  ', '   ##', '  #  ', '  #  ', '##   '],
  '~': ['     ', '     ', ' ##  #', '#  ##', '     ', '     ', '     '],
};

export const GLYPH_W = 5;
export const GLYPH_H = 7;
/** Horizontal advance per character at scale 1 (glyph + 1px gap). */
export const GLYPH_ADVANCE = 6;

export function textWidth(text: string, scale: number): number {
  return text.length === 0 ? 0 : (text.length * GLYPH_ADVANCE - 1) * scale;
}

// ─── Canvas ──────────────────────────────────────────────────────────────────

export class RasterCanvas {
  readonly data: Uint8ClampedArray;

  constructor(readonly width: number, readonly height: number, bg: Rgba) {
    this.data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      this.data[i * 4] = bg.r;
      this.data[i * 4 + 1] = bg.g;
      this.data[i * 4 + 2] = bg.b;
      this.data[i * 4 + 3] = 255;
    }
  }

  /** Alpha-blend one pixel. Canvas is always opaque underneath. */
  blend(x: number, y: number, c: Rgba): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || c.a === 0) return;
    const i = (y * this.width + x) * 4;
    if (c.a >= 255) {
      this.data[i] = c.r;
      this.data[i + 1] = c.g;
      this.data[i + 2] = c.b;
      this.data[i + 3] = 255;
      return;
    }
    const t = c.a / 255;
    this.data[i] = Math.round(c.r * t + this.data[i] * (1 - t));
    this.data[i + 1] = Math.round(c.g * t + this.data[i + 1] * (1 - t));
    this.data[i + 2] = Math.round(c.b * t + this.data[i + 2] * (1 - t));
    this.data[i + 3] = 255;
  }

  fillRect(x: number, y: number, w: number, h: number, c: Rgba): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) this.blend(xx, yy, c);
    }
  }

  strokeRect(x: number, y: number, w: number, h: number, c: Rgba, lineWidth = 1): void {
    if (w <= 0 || h <= 0) return;
    this.fillRect(x, y, w, lineWidth, c);
    this.fillRect(x, y + h - lineWidth, w, lineWidth, c);
    this.fillRect(x, y, lineWidth, h, c);
    this.fillRect(x + w - lineWidth, y, lineWidth, h, c);
  }

  /** Diagonal hatch for opaque regions (canvas, video, iframe, img). */
  hatchRect(x: number, y: number, w: number, h: number, c: Rgba, step = 12): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        if ((xx + yy) % step === 0) this.blend(xx, yy, c);
      }
    }
  }

  drawText(x: number, y: number, text: string, scale: number, c: Rgba, bold = false): void {
    let cx = Math.round(x);
    const cy = Math.round(y);
    for (const ch of text) {
      const glyph = FONT[ch] ?? FONT['?'];
      for (let row = 0; row < GLYPH_H; row++) {
        for (let col = 0; col < GLYPH_W; col++) {
          if (glyph[row][col] !== '#') continue;
          this.fillRect(cx + col * scale, cy + row * scale, scale, scale, c);
          if (bold) this.fillRect(cx + col * scale + 1, cy + row * scale, scale, scale, c);
        }
      }
      cx += GLYPH_ADVANCE * scale;
    }
  }
}

// ─── PNG encoder ─────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Encode an opaque RGBA canvas as PNG. `textChunks` become tEXt
 * metadata (latin-1, keys without spaces) so the honesty label
 * travels with the file even when HTTP headers are stripped.
 */
export function encodePng(
  canvas: RasterCanvas,
  textChunks: Record<string, string> = {},
): Buffer {
  const { width, height, data } = canvas;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 4; // Paeth filter
    for (let x = 0; x < stride; x++) {
      const cur = data[y * stride + x];
      const left = x >= 4 ? data[y * stride + x - 4] : 0;
      const up = y > 0 ? data[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= 4 ? data[(y - 1) * stride + x - 4] : 0;
      raw[rowStart + 1 + x] = (cur - paeth(left, up, upLeft)) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const parts: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
  ];
  for (const [key, value] of Object.entries(textChunks)) {
    const cleanKey = key.replace(/[^\x20-\x7e]/g, '').slice(0, 79);
    const cleanValue = value.replace(/[^\x20-\x7e\n]/g, '?').slice(0, 1000);
    if (!cleanKey) continue;
    parts.push(chunk('tEXt', Buffer.concat([
      Buffer.from(cleanKey, 'latin1'), Buffer.from([0]),
      Buffer.from(cleanValue, 'latin1'),
    ])));
  }
  parts.push(chunk('IDAT', deflateSync(raw, { level: 6 })));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}
