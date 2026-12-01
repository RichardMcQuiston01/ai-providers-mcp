import { deflateSync } from 'node:zlib';

const PNG_SIGNATURE: readonly number[] = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
];

function buildCrcTable(): Uint32Array {
  const table: Uint32Array = new Uint32Array(256);
  for (let index: number = 0; index < 256; index += 1) {
    let value: number = index;
    for (let bit: number = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

const CRC_TABLE: Uint32Array = buildCrcTable();

function crc32(bytes: Uint8Array): number {
  let crc: number = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** One PNG chunk: length, type, data, then the CRC of type and data. */
function buildChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk: Uint8Array = new Uint8Array(12 + data.length);
  const view: DataView = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  for (let index: number = 0; index < 4; index += 1) {
    chunk[4 + index] = type.charCodeAt(index);
  }
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

/**
 * A small real PNG (a colour gradient with a bright square) to send to image
 * providers, so the check needs no file on disk and no network.
 */
export function buildTestPng(size: number = 256): Uint8Array {
  const header: Uint8Array = new Uint8Array(13);
  const headerView: DataView = new DataView(header.buffer);
  headerView.setUint32(0, size);
  headerView.setUint32(4, size);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB

  const rowBytes: number = 1 + size * 3;
  const raw: Uint8Array = new Uint8Array(rowBytes * size);
  const squareStart: number = Math.floor(size * 0.35);
  const squareEnd: number = Math.floor(size * 0.65);
  for (let y: number = 0; y < size; y += 1) {
    const rowStart: number = y * rowBytes;
    raw[rowStart] = 0; // filter: none
    for (let x: number = 0; x < size; x += 1) {
      const inSquare: boolean =
        x >= squareStart && x < squareEnd && y >= squareStart && y < squareEnd;
      const pixel: number = rowStart + 1 + x * 3;
      raw[pixel] = inSquare ? 250 : Math.floor((x / size) * 200);
      raw[pixel + 1] = inSquare ? 220 : Math.floor((y / size) * 200);
      raw[pixel + 2] = inSquare ? 60 : 140;
    }
  }

  const parts: Uint8Array[] = [
    Uint8Array.from(PNG_SIGNATURE),
    buildChunk('IHDR', header),
    buildChunk('IDAT', new Uint8Array(deflateSync(raw))),
    buildChunk('IEND', new Uint8Array(0)),
  ];
  const total: number = parts.reduce(
    (sum: number, part: Uint8Array): number => sum + part.length,
    0
  );
  const png: Uint8Array = new Uint8Array(total);
  let offset: number = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}
