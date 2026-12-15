/**
 * Dependency-free ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1..10)
 * producing an escaped inline SVG. Used to display local pairing links without trusting
 * server-supplied SVG or HTML.
 */

interface QrVersionSpec {
  version: number;
  size: number;
  totalData: number;
  ecPerBlock: number;
  blocks: ReadonlyArray<readonly [count: number, dataCodewords: number]>;
  align: readonly number[];
  versionBits: number;
}

const VERSIONS: readonly QrVersionSpec[] = [
  { version: 1, size: 21, totalData: 19, ecPerBlock: 7, blocks: [[1, 19]], align: [], versionBits: 0 },
  { version: 2, size: 25, totalData: 34, ecPerBlock: 10, blocks: [[1, 34]], align: [6, 18], versionBits: 0 },
  { version: 3, size: 29, totalData: 55, ecPerBlock: 15, blocks: [[1, 55]], align: [6, 22], versionBits: 0 },
  { version: 4, size: 33, totalData: 80, ecPerBlock: 20, blocks: [[1, 80]], align: [6, 26], versionBits: 0 },
  { version: 5, size: 37, totalData: 108, ecPerBlock: 26, blocks: [[1, 108]], align: [6, 30], versionBits: 0 },
  { version: 6, size: 41, totalData: 136, ecPerBlock: 18, blocks: [[2, 68]], align: [6, 34], versionBits: 0 },
  { version: 7, size: 45, totalData: 156, ecPerBlock: 20, blocks: [[2, 78]], align: [6, 22, 38], versionBits: 0x07c94 },
  { version: 8, size: 49, totalData: 194, ecPerBlock: 24, blocks: [[2, 97]], align: [6, 24, 42], versionBits: 0x085bc },
  { version: 9, size: 53, totalData: 232, ecPerBlock: 30, blocks: [[2, 116]], align: [6, 26, 46], versionBits: 0x09a99 },
  { version: 10, size: 57, totalData: 274, ecPerBlock: 18, blocks: [[2, 68], [2, 69]], align: [6, 28, 50], versionBits: 0x0a4d3 },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecCount; i++) rem[i] = rem[i]! ^ gfMul(gen[i + 1]!, factor);
    }
  }
  return rem;
}

function formatBits(mask: number): number {
  // ECC Level L = 01
  const data = (0b01 << 3) | (mask & 0b111);
  let rem = data << 10;
  for (let bit = 14; bit >= 10; bit--) {
    if ((rem >> bit) & 1) rem ^= 0x537 << (bit - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function encodeDataCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  const push = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  const countBits = spec.version <= 9 ? 8 : 16;
  push(0b0100, 4); // Byte mode
  push(bytes.length, countBits);
  for (const byte of bytes) push(byte, 8);
  const totalBits = spec.totalData * 8;
  const terminator = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const out = new Uint8Array(spec.totalData);
  let index = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0;
    for (let b = 0; b < 8; b++) value = (value << 1) | bits[i + b]!;
    out[index++] = value;
  }
  const pad = [0xec, 0x11];
  let padIndex = 0;
  while (index < out.length) out[index++] = pad[padIndex++ % 2]!;
  return out;
}

function interleave(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (const [count, length] of spec.blocks) {
    for (let i = 0; i < count; i++) {
      const slice = data.subarray(offset, offset + length);
      offset += length;
      dataBlocks.push(slice);
      ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
    }
  }
  const maxData = Math.max(...dataBlocks.map((b) => b.length));
  const result: number[] = [];
  for (let i = 0; i < maxData; i++) {
    for (const block of dataBlocks) if (i < block.length) result.push(block[i]!);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) result.push(block[i]!);
  }
  return Uint8Array.from(result);
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function placeFormat(modules: Uint8Array, size: number, mask: number): void {
  const bits = formatBits(mask);
  const set = (r: number, c: number, dark: boolean) => {
    modules[r * size + c] = dark ? 1 : 0;
  };
  for (let i = 0; i <= 5; i++) set(8, i, ((bits >> (14 - i)) & 1) === 1);
  set(8, 7, ((bits >> 8) & 1) === 1);
  set(8, 8, ((bits >> 7) & 1) === 1);
  set(7, 8, ((bits >> 6) & 1) === 1);
  for (let i = 9; i < 15; i++) set(14 - i, 8, ((bits >> (14 - i)) & 1) === 1);
  for (let i = 0; i < 8; i++) set(8, size - 1 - i, ((bits >> i) & 1) === 1);
  for (let i = 0; i < 7; i++) set(size - 7 + i, 8, ((bits >> (14 - i)) & 1) === 1);
  set(size - 8, 8, true);
}

function penalty(modules: Uint8Array, size: number): number {
  let score = 0;
  for (let r = 0; r < size; r++) {
    let run = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r * size + c] === modules[r * size + c - 1]) {
        run++;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let c = 0; c < size; c++) {
    let run = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r * size + c] === modules[(r - 1) * size + c]) {
        run++;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  let dark = 0;
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r * size + c]!;
      if (v === modules[r * size + c + 1] && v === modules[(r + 1) * size + c] && v === modules[(r + 1) * size + c + 1]) {
        score += 3;
      }
    }
  }
  for (const m of modules) dark += m;
  const diff = Math.abs(Math.floor((dark * 100) / (size * size)) - 50);
  score += Math.floor(diff / 5) * 10;
  return score;
}

export function encodeQrMatrix(text: string): { size: number; modules: Uint8Array } {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSIONS.find((v) => {
    const headerBytes = v.version <= 9 ? 2 : 3;
    return bytes.length <= v.totalData - headerBytes;
  });
  if (!spec) {
    throw new RangeError("Pairing link is too long to encode as a QR code.");
  }

  const size = spec.size;
  const base = new Uint8Array(size * size);
  const reserved = new Uint8Array(size * size);
  const setFixed = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    base[r * size + c] = dark ? 1 : 0;
    reserved[r * size + c] = 1;
  };

  const finder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inBox && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFixed(top + dr, left + dc, dark);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }

  for (const r of spec.align) {
    for (const c of spec.align) {
      if (reserved[r * size + c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFixed(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Reserve format info cells
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      reserved[8 * size + i] = 1;
      reserved[i * size + 8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) reserved[8 * size + (size - 1 - i)] = 1;
  for (let i = 0; i < 7; i++) reserved[(size - 7 + i) * size + 8] = 1;
  setFixed(size - 8, 8, true);

  if (spec.versionBits !== 0) {
    for (let i = 0; i < 18; i++) {
      const bit = ((spec.versionBits >> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFixed(a, b, bit);
      setFixed(b, a, bit);
    }
  }

  const codewords = interleave(encodeDataCodewords(bytes, spec), spec);
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (reserved[r * size + c]) continue;
        const dark = bitIndex < totalBits ? (((codewords[bitIndex >> 3]! >> (7 - (bitIndex & 7))) & 1) === 1) : false;
        bitIndex++;
        base[r * size + c] = dark ? 1 : 0;
      }
    }
    upward = !upward;
  }

  let bestScore = Number.POSITIVE_INFINITY;
  let bestModules = base;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.slice();
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!reserved[r * size + c] && maskBit(mask, r, c)) {
          candidate[r * size + c] = candidate[r * size + c]! ^ 1;
        }
      }
    }
    placeFormat(candidate, size, mask);
    const score = penalty(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestModules = candidate;
    }
  }
  return { size, modules: bestModules };
}

/** Renders a pairing link as a deterministic, self-contained inline SVG QR code. */
export function renderQrSvg(payload: string, label = "Pairing QR code"): string {
  const escapedLabel = String(label).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  let matrix: { size: number; modules: Uint8Array };
  try {
    matrix = encodeQrMatrix(payload);
  } catch {
    return `<p part="qr" class="sub" role="status" aria-label="${escapedLabel}">QR code unavailable for this link.</p>`;
  }
  const { size, modules } = matrix;
  const quiet = 4;
  const viewBox = size + quiet * 2;
  const pathParts: string[] = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r * size + c]) {
        pathParts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }
  return `<svg part="qr" class="qr" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewBox} ${viewBox}" role="img" aria-label="${escapedLabel}" shape-rendering="crispEdges"><rect width="${viewBox}" height="${viewBox}" fill="#ffffff"/><path fill="#111111" d="${pathParts.join("")}"/></svg>`;
}
