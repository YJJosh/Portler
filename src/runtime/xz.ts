/**
 * Decompresses .xz files with Node alone, which has no xz support: the container format (tukaani.org/xz/xz-file-format.txt)
 * with the LZMA2 filter, the one `xz` uses unless told otherwise, and CRC32, CRC64 or SHA-256 checks. The LZMA decoder
 * follows the LZMA SDK (7-zip.org/sdk.html) and XZ Embedded. Archives are checksummed before they get here; the
 * decoder still refuses anything malformed instead of guessing.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { crc32 } from 'node:zlib';

const HEADER_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
const FOOTER_MAGIC = Buffer.from([0x59, 0x5a]);
const LZMA2_FILTER = 0x21;
/** Larger than any runtime's dictionary (xz -9 uses 64 MiB, Rust 128 MiB). The window grows to it only as data
 * arrives, so a small file cannot make Portler set aside that much memory. */
const MAX_DICTIONARY = 1536 * 1024 ** 2;
const FIRST_WINDOW = 1024 ** 2;
const CHECK_SIZES: Record<number, number> = { 0: 0, 1: 4, 4: 8, 10: 32 };

class XzError extends Error {
  constructor(message: string) {
    super(`the .xz archive ${message}`);
  }
}

// ------------------------------------------------------------------------------------------------------------- CRC64

const CRC64_LOW = new Uint32Array(256);
const CRC64_HIGH = new Uint32Array(256);
// ECMA-182, reflected (0xC96C5795D7870F42), as two 32-bit halves: BigInt per byte would be far too slow.
for (let n = 0; n < 256; n += 1) {
  let low = n;
  let high = 0;
  for (let k = 0; k < 8; k += 1) {
    const carry = low & 1;
    low = ((low >>> 1) | ((high & 1) << 31)) >>> 0;
    high >>>= 1;
    if (carry) {
      low = (low ^ 0xd7870f42) >>> 0;
      high = (high ^ 0xc96c5795) >>> 0;
    }
  }
  CRC64_LOW[n] = low;
  CRC64_HIGH[n] = high;
}

class Crc64 {
  private low = 0xffffffff;
  private high = 0xffffffff;

  update(data: Uint8Array): void {
    let low = this.low;
    let high = this.high;
    for (let i = 0; i < data.length; i += 1) {
      const index = (low ^ data[i]!) & 0xff;
      low = (((low >>> 8) | (high << 24)) ^ CRC64_LOW[index]!) >>> 0;
      high = ((high >>> 8) ^ CRC64_HIGH[index]!) >>> 0;
    }
    this.low = low;
    this.high = high;
  }

  digest(): Buffer {
    const out = Buffer.alloc(8);
    out.writeUInt32LE((this.low ^ 0xffffffff) >>> 0, 0);
    out.writeUInt32LE((this.high ^ 0xffffffff) >>> 0, 4);
    return out;
  }
}

/** The check a block's data must match: CRC32, CRC64, SHA-256, or none. */
function checker(type: number): { update(data: Uint8Array): void; digest(): Buffer } {
  if (type === 0) return { update: () => {}, digest: () => Buffer.alloc(0) };
  if (type === 1) {
    let value = 0;
    return {
      update: (data) => (value = crc32(data, value)),
      digest: () => {
        const out = Buffer.alloc(4);
        out.writeUInt32LE(value >>> 0, 0);
        return out;
      },
    };
  }
  if (type === 4) return new Crc64();
  const hash = createHash('sha256');
  return { update: (data) => hash.update(data), digest: () => hash.digest() };
}

// -------------------------------------------------------------------------------------------------- the LZMA decoder

const STATES = 12;
const POS_STATES_MAX = 16;
const MATCH_LEN_MIN = 2;
const END_POS_MODEL_INDEX = 14;
const FULL_DISTANCES = 128;
const ALIGN_BITS = 4;
const PROB_INIT = 1024;

function probs(length: number): Uint16Array {
  return new Uint16Array(length).fill(PROB_INIT);
}

class LengthDecoder {
  choice = probs(2);
  low = probs(POS_STATES_MAX << 3);
  mid = probs(POS_STATES_MAX << 3);
  high = probs(256);

  reset(): void {
    for (const table of [this.choice, this.low, this.mid, this.high]) table.fill(PROB_INIT);
  }
}

/** One LZMA2 stream: the dictionary and the coder state that chunks carry over. */
class Lzma2Decoder {
  private dict: Uint8Array;
  private pos = 0;
  /** Valid bytes behind `pos`, up to the dictionary's size. */
  private full = 0;
  private flushed = 0;
  private out: Buffer[] = [];

  private lc = 0;
  private lp = 0;
  private pb = 0;
  private hasProps = false;
  private needDictReset = true;
  private state = 0;
  private rep0 = 0;
  private rep1 = 0;
  private rep2 = 0;
  private rep3 = 0;

  private literal = probs(0x300 << 4);
  private isMatch = probs(STATES << 4);
  private isRep = probs(STATES);
  private isRepG0 = probs(STATES);
  private isRepG1 = probs(STATES);
  private isRepG2 = probs(STATES);
  private isRep0Long = probs(STATES << 4);
  private posSlot = probs(4 << 6);
  private posSpecial = probs(FULL_DISTANCES - END_POS_MODEL_INDEX);
  private align = probs(1 << ALIGN_BITS);
  private matchLength = new LengthDecoder();
  private repLength = new LengthDecoder();

  // The range decoder over the current chunk.
  private input: Uint8Array = new Uint8Array(0);
  private inPos = 0;
  private inEnd = 0;
  private range = 0;
  private code = 0;

  private readonly dictionarySize: number;

  constructor(dictionarySize: number) {
    this.dictionarySize = dictionarySize;
    this.dict = new Uint8Array(Math.min(dictionarySize, FIRST_WINDOW));
  }

  private resetState(): void {
    this.state = 0;
    this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
    for (const table of [this.literal, this.isMatch, this.isRep, this.isRepG0, this.isRepG1, this.isRepG2, this.isRep0Long, this.posSlot, this.posSpecial, this.align]) {
      table.fill(PROB_INIT);
    }
    this.matchLength.reset();
    this.repLength.reset();
  }

  private setProps(byte: number): void {
    if (byte > (4 * 5 + 4) * 9 + 8) throw new XzError('has broken LZMA properties');
    this.lc = byte % 9;
    const rest = Math.floor(byte / 9);
    this.lp = rest % 5;
    this.pb = Math.floor(rest / 5);
    if (this.lc + this.lp > 4 || this.pb > 4) throw new XzError('has broken LZMA2 properties');
    if (this.literal.length !== 0x300 << (this.lc + this.lp)) this.literal = probs(0x300 << (this.lc + this.lp));
    this.hasProps = true;
  }

  private put(byte: number): void {
    this.dict[this.pos] = byte;
    this.pos += 1;
    if (this.full < this.dictionarySize) this.full += 1;
    if (this.pos === this.dict.length) this.atEnd();
  }

  /** At the end of the window: one smaller than the dictionary grows, as everything decoded is still in one piece
   * from its start; a full-size one wraps. */
  private atEnd(): void {
    if (this.dict.length < this.dictionarySize) {
      const grown = new Uint8Array(Math.min(this.dictionarySize, this.dict.length * 2));
      grown.set(this.dict);
      this.dict = grown;
    } else {
      this.wrap();
    }
  }

  private wrap(): void {
    this.out.push(Buffer.from(this.dict.subarray(this.flushed, this.pos)));
    this.pos = 0;
    this.flushed = 0;
  }

  private copyMatch(distance: number, length: number): void {
    // Before the window has its full size nothing has wrapped, so `from` stays below `pos`.
    let from = this.pos - distance - 1;
    if (from < 0) from += this.dict.length;
    for (let i = 0; i < length; i += 1) {
      this.dict[this.pos] = this.dict[from]!;
      this.pos += 1;
      from += 1;
      if (from === this.dict.length) from = 0;
      if (this.pos === this.dict.length) this.atEnd();
    }
    this.full = Math.min(this.full + length, this.dictionarySize);
  }

  private byteBack(distance: number): number {
    const index = this.pos - distance - 1;
    return this.dict[index < 0 ? index + this.dict.length : index]!;
  }

  /** The bytes decoded since the last call. */
  take(): Buffer[] {
    if (this.pos > this.flushed) this.out.push(Buffer.from(this.dict.subarray(this.flushed, this.pos)));
    this.flushed = this.pos;
    const out = this.out;
    this.out = [];
    return out;
  }

  // ------------------------------------------------------------------------------------------------- range decoder

  private nextByte(): number {
    if (this.inPos >= this.inEnd) throw new XzError('has an LZMA chunk that ends early');
    return this.input[this.inPos++]!;
  }

  private bit(table: Uint16Array, index: number): number {
    const probability = table[index]!;
    const bound = (this.range >>> 11) * probability;
    let bit: number;
    if (this.code >>> 0 < bound >>> 0) {
      this.range = bound;
      table[index] = probability + ((2048 - probability) >>> 5);
      bit = 0;
    } else {
      this.range = (this.range - bound) >>> 0;
      this.code = (this.code - bound) >>> 0;
      table[index] = probability - (probability >>> 5);
      bit = 1;
    }
    if (this.range >>> 0 < 0x1000000) {
      this.range = (this.range << 8) >>> 0;
      this.code = ((this.code << 8) | this.nextByte()) >>> 0;
    }
    return bit;
  }

  private tree(table: Uint16Array, offset: number, bits: number): number {
    let symbol = 1;
    for (let i = 0; i < bits; i += 1) symbol = (symbol << 1) | this.bit(table, offset + symbol);
    return symbol - (1 << bits);
  }

  private reverseTree(table: Uint16Array, offset: number, bits: number): number {
    let symbol = 1;
    let result = 0;
    for (let i = 0; i < bits; i += 1) {
      const bit = this.bit(table, offset + symbol);
      symbol = (symbol << 1) | bit;
      result |= bit << i;
    }
    return result >>> 0;
  }

  private direct(bits: number): number {
    let result = 0;
    for (let i = 0; i < bits; i += 1) {
      this.range >>>= 1;
      let bit = 0;
      if (this.code >>> 0 >= this.range >>> 0) {
        this.code = (this.code - this.range) >>> 0;
        bit = 1;
      }
      result = ((result << 1) | bit) >>> 0;
      if (this.range >>> 0 < 0x1000000) {
        this.range = (this.range << 8) >>> 0;
        this.code = ((this.code << 8) | this.nextByte()) >>> 0;
      }
    }
    return result;
  }

  private length(decoder: LengthDecoder, posState: number): number {
    if (this.bit(decoder.choice, 0) === 0) return this.tree(decoder.low, posState << 3, 3);
    if (this.bit(decoder.choice, 1) === 0) return 8 + this.tree(decoder.mid, posState << 3, 3);
    return 16 + this.tree(decoder.high, 0, 8);
  }

  private distance(length: number): number {
    const lengthState = length < 4 ? length : 3;
    const slot = this.tree(this.posSlot, lengthState << 6, 6);
    if (slot < 4) return slot;
    const directBits = (slot >>> 1) - 1;
    let distance = ((2 | (slot & 1)) << directBits) >>> 0;
    if (slot < END_POS_MODEL_INDEX) return (distance + this.reverseTree(this.posSpecial, distance - slot - 1, directBits)) >>> 0;
    distance = (distance + (this.direct(directBits - ALIGN_BITS) << ALIGN_BITS)) >>> 0;
    return (distance + this.reverseTree(this.align, 0, ALIGN_BITS)) >>> 0;
  }

  // ----------------------------------------------------------------------------------------------------- chunks

  /** One LZMA chunk: `size` bytes out of `input[start, end)`. */
  private lzmaChunk(input: Uint8Array, start: number, end: number, size: number): void {
    this.input = input;
    this.inPos = start;
    this.inEnd = end;
    if (this.nextByte() !== 0) throw new XzError('has a broken LZMA chunk');
    this.range = 0xffffffff;
    this.code = 0;
    for (let i = 0; i < 4; i += 1) this.code = ((this.code << 8) | this.nextByte()) >>> 0;

    const pbMask = (1 << this.pb) - 1;
    const lpMask = (1 << this.lp) - 1;
    let left = size;
    while (left > 0) {
      const posState = this.pos & pbMask;
      const state = this.state;
      if (this.bit(this.isMatch, (state << 4) + posState) === 0) {
        const previous = this.full > 0 ? this.byteBack(0) : 0;
        const base = 0x300 * (((this.pos & lpMask) << this.lc) + (previous >>> (8 - this.lc)));
        let symbol = 1;
        if (state < 7) {
          while (symbol < 0x100) symbol = (symbol << 1) | this.bit(this.literal, base + symbol);
        } else {
          if (this.rep0 >= this.full) throw new XzError('has an LZMA match before its start');
          let matchByte = this.byteBack(this.rep0);
          let offset = 0x100;
          while (symbol < 0x100) {
            matchByte <<= 1;
            const matchBit = matchByte & offset;
            const bit = this.bit(this.literal, base + offset + matchBit + symbol);
            symbol = (symbol << 1) | bit;
            offset &= bit ? matchBit : ~matchBit;
          }
        }
        this.put(symbol & 0xff);
        this.state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
        left -= 1;
        continue;
      }
      let length: number;
      if (this.bit(this.isRep, state) === 0) {
        this.rep3 = this.rep2;
        this.rep2 = this.rep1;
        this.rep1 = this.rep0;
        length = this.length(this.matchLength, posState);
        this.state = state < 7 ? 7 : 10;
        this.rep0 = this.distance(length);
        // LZMA2 has no end marker: a distance of all ones is corrupt data here.
        if (this.rep0 === 0xffffffff) throw new XzError('has an end marker inside an LZMA2 chunk');
      } else {
        if (this.bit(this.isRepG0, state) === 0) {
          if (this.bit(this.isRep0Long, (state << 4) + posState) === 0) {
            if (this.rep0 >= this.full) throw new XzError('has an LZMA match before its start');
            this.state = state < 7 ? 9 : 11;
            this.put(this.byteBack(this.rep0));
            left -= 1;
            continue;
          }
        } else {
          let distance: number;
          if (this.bit(this.isRepG1, state) === 0) {
            distance = this.rep1;
          } else {
            if (this.bit(this.isRepG2, state) === 0) {
              distance = this.rep2;
            } else {
              distance = this.rep3;
              this.rep3 = this.rep2;
            }
            this.rep2 = this.rep1;
          }
          this.rep1 = this.rep0;
          this.rep0 = distance;
        }
        length = this.length(this.repLength, posState);
        this.state = state < 7 ? 8 : 11;
      }
      length += MATCH_LEN_MIN;
      if (this.rep0 >= this.full) throw new XzError('has an LZMA match before its start');
      if (length > left) throw new XzError('has an LZMA match past the end of its chunk');
      left -= length;
      this.copyMatch(this.rep0, length);
    }
    if (this.inPos !== this.inEnd || this.code !== 0) throw new XzError('has an LZMA chunk with data left over');
  }

  /** Decodes LZMA2 data from `offset`, yielding the bytes each chunk made. Returns where the data ends, after its end byte. */
  *decode(input: Uint8Array, offset: number): Generator<Buffer[], number> {
    let at = offset;
    for (;;) {
      if (at >= input.length) throw new XzError('ends inside its LZMA2 data');
      const control = input[at]!;
      if (control === 0x00) return at + 1;
      if (control === 0x01 || control === 0x02) {
        if (at + 3 > input.length) throw new XzError('ends inside its LZMA2 data');
        const size = ((input[at + 1]! << 8) | input[at + 2]!) + 1;
        if (control === 0x01) this.resetDictionary();
        else if (this.needDictReset) throw new XzError('has LZMA2 data without a dictionary reset');
        const start = at + 3;
        if (start + size > input.length) throw new XzError('ends inside its LZMA2 data');
        for (let i = 0; i < size; i += 1) this.put(input[start + i]!);
        at = start + size;
      } else if (control >= 0x80) {
        if (at + 5 > input.length) throw new XzError('ends inside its LZMA2 data');
        const size = (((control & 0x1f) << 16) | (input[at + 1]! << 8) | input[at + 2]!) + 1;
        const packed = ((input[at + 3]! << 8) | input[at + 4]!) + 1;
        const reset = (control >>> 5) & 0x3;
        at += 5;
        if (reset === 3) this.resetDictionary();
        else if (this.needDictReset) throw new XzError('has LZMA2 data without a dictionary reset');
        if (reset >= 2) {
          if (at >= input.length) throw new XzError('ends inside its LZMA2 data');
          this.setProps(input[at]!);
          at += 1;
        } else if (!this.hasProps) {
          throw new XzError('has an LZMA2 chunk without properties');
        }
        if (reset >= 1) this.resetState();
        if (at + packed > input.length) throw new XzError('ends inside its LZMA2 data');
        this.lzmaChunk(input, at, at + packed, size);
        at += packed;
      } else {
        throw new XzError(`has an unknown LZMA2 control byte 0x${control.toString(16)}`);
      }
      yield this.take();
    }
  }

  private resetDictionary(): void {
    this.out.push(...this.take());
    this.pos = 0;
    this.flushed = 0;
    this.full = 0;
    this.needDictReset = false;
  }
}

// ----------------------------------------------------------------------------------------------------- the container

/** A multibyte integer of the .xz format: 7 bits a byte, least significant first. */
function varint(input: Uint8Array, offset: number): [value: number, next: number] {
  let value = 0;
  for (let i = 0; i < 9; i += 1) {
    if (offset + i >= input.length) throw new XzError('ends inside a header');
    const byte = input[offset + i]!;
    value += (byte & 0x7f) * 2 ** (7 * i);
    if ((byte & 0x80) === 0) {
      if (i > 0 && byte === 0) throw new XzError('has a broken number');
      if (value > Number.MAX_SAFE_INTEGER) throw new XzError('has a number too large');
      return [value, offset + i + 1];
    }
  }
  throw new XzError('has a broken number');
}

function crcOk(input: Uint8Array, start: number, end: number, at: number): boolean {
  if (at + 4 > input.length) return false;
  return crc32(input.subarray(start, end)) >>> 0 === Buffer.from(input.buffer, input.byteOffset + at, 4).readUInt32LE(0);
}

/** The decompressed bytes of the .xz file `file`, a piece at a time. */
export async function* xzChunks(file: string): AsyncGenerator<Buffer> {
  // The Buffer itself: a copy would hold the download twice next to the window.
  const input: Uint8Array = await fs.readFile(file);
  let at = 0;
  let streams = 0;
  while (at < input.length) {
    // Stream padding: zero bytes, four at a time, between and after streams.
    if (streams > 0 && input[at] === 0) {
      if (at + 4 > input.length || input[at + 1] !== 0 || input[at + 2] !== 0 || input[at + 3] !== 0) throw new XzError('has broken stream padding');
      at += 4;
      continue;
    }
    if (at + 12 > input.length || !Buffer.from(input.subarray(at, at + 6)).equals(HEADER_MAGIC)) throw new XzError('does not start with an xz header');
    if (input[at + 6] !== 0 || !crcOk(input, at + 6, at + 8, at + 8)) throw new XzError('has a broken stream header');
    const checkType = input[at + 7]!;
    const checkSize = CHECK_SIZES[checkType];
    if (checkSize === undefined) throw new XzError(`uses check type ${checkType}, which Portler cannot verify`);
    const flags = input.subarray(at + 6, at + 8);
    at += 12;
    const records: Array<[unpadded: number, size: number]> = [];

    // Blocks, until the index starts.
    while (input[at] !== 0x00) {
      if (at >= input.length) throw new XzError('ends before its index');
      const headerStart = at;
      const headerSize = (input[at]! + 1) * 4;
      if (headerStart + headerSize > input.length || !crcOk(input, headerStart, headerStart + headerSize - 4, headerStart + headerSize - 4)) {
        throw new XzError('has a broken block header');
      }
      const blockFlags = input[at + 1]!;
      if (blockFlags & 0x3c) throw new XzError('has a block header with unknown flags');
      let next = at + 2;
      let declaredPacked: number | undefined;
      let declaredSize: number | undefined;
      if (blockFlags & 0x40) [declaredPacked, next] = varint(input, next);
      if (blockFlags & 0x80) [declaredSize, next] = varint(input, next);
      if ((blockFlags & 0x03) !== 0) throw new XzError('uses a filter besides LZMA2 (such as BCJ), which Portler cannot read');
      let filter: number;
      let propsSize: number;
      [filter, next] = varint(input, next);
      [propsSize, next] = varint(input, next);
      if (filter !== LZMA2_FILTER || propsSize !== 1) throw new XzError(`uses filter 0x${filter.toString(16)}, which Portler cannot read`);
      // The fields so far and the dictionary byte must all lie before the header's CRC.
      if (next >= headerStart + headerSize - 4) throw new XzError('has a broken block header');
      const dictByte = input[next]!;
      if (dictByte > 40) throw new XzError('has a broken LZMA2 dictionary size');
      const dictionarySize = dictByte === 40 ? 0xffffffff : (2 | (dictByte & 1)) * 2 ** (Math.floor(dictByte / 2) + 11);
      if (dictionarySize > MAX_DICTIONARY) throw new XzError('needs a larger dictionary than Portler allows');
      next += 1;
      for (; next < headerStart + headerSize - 4; next += 1) if (input[next] !== 0) throw new XzError('has a broken block header');

      const dataStart = headerStart + headerSize;
      const check = checker(checkType);
      const decoder = new Lzma2Decoder(dictionarySize);
      let produced = 0;
      // Output goes on as it is made: a whole block can be hundreds of MB. A block that then fails its check throws,
      // and the caller unpacks into a staging folder it throws away.
      const decoding = decoder.decode(input, dataStart);
      let step = decoding.next();
      for (; !step.done; step = decoding.next()) {
        for (const piece of step.value) {
          check.update(piece);
          produced += piece.length;
          yield piece;
        }
      }
      const dataEnd = step.value;
      if (declaredPacked !== undefined && declaredPacked !== dataEnd - dataStart) throw new XzError('has a block whose size does not match its header');
      if (declaredSize !== undefined && declaredSize !== produced) throw new XzError('has a block whose size does not match its header');
      let blockEnd = dataEnd;
      while (blockEnd % 4 !== 0) {
        if (input[blockEnd] !== 0) throw new XzError('has broken block padding');
        blockEnd += 1;
      }
      if (blockEnd + checkSize > input.length || !Buffer.from(input.subarray(blockEnd, blockEnd + checkSize)).equals(check.digest())) {
        throw new XzError('fails its integrity check');
      }
      records.push([dataEnd - headerStart + checkSize, produced]);
      at = blockEnd + checkSize;
    }

    // The index: its records must match the blocks.
    const indexStart = at;
    let count: number;
    [count, at] = varint(input, at + 1);
    if (count !== records.length) throw new XzError('has an index that does not match its blocks');
    for (const [unpadded, size] of records) {
      let value: number;
      [value, at] = varint(input, at);
      if (value !== unpadded) throw new XzError('has an index that does not match its blocks');
      [value, at] = varint(input, at);
      if (value !== size) throw new XzError('has an index that does not match its blocks');
    }
    while ((at - indexStart) % 4 !== 0) {
      if (input[at] !== 0) throw new XzError('has broken index padding');
      at += 1;
    }
    if (!crcOk(input, indexStart, at, at)) throw new XzError('has a broken index');
    at += 4;

    // The footer repeats the flags and the index's size.
    if (at + 12 > input.length || !crcOk(input, at + 4, at + 10, at)) throw new XzError('has a broken stream footer');
    const backward = (Buffer.from(input.buffer, input.byteOffset + at + 4, 4).readUInt32LE(0) + 1) * 4;
    if (backward !== at - indexStart || !Buffer.from(input.subarray(at + 8, at + 10)).equals(Buffer.from(flags)) || !Buffer.from(input.subarray(at + 10, at + 12)).equals(FOOTER_MAGIC)) {
      throw new XzError('has a broken stream footer');
    }
    at += 12;
    streams += 1;
  }
  if (streams === 0) throw new XzError('is empty');
}
