'use strict';

const {Readable} = require('node:stream');

// Record only spans of at least one second of exact PCM16 zeroes, once at
// ingestion. The recording stays intact. Offsets in the index are samples.
class ZeroIndex {
  constructor(rate = 16000) {
    this.rate = rate;
    this.keep = Math.round(rate * 0.2);
    this.runs = [];
    this.position = 0;
    this.start = 0;
  }

  append(pcm) {
    let {position, start} = this;
    for (let i = 0; i < pcm.length; i += 2, position++) {
      if (pcm[i] || pcm[i+1]) {
        if (position - start >= this.rate) this.runs.at(-1).end = position;
        start = position + 1;
      } else if (position + 1 - start === this.rate) {
        this.runs.push({start, end:position + 1});
      }
    }
    if (position - start >= this.rate) this.runs.at(-1).end = position;
    this.start = start;
    this.position = position;
  }

  compact(source, header, start, end) {
    // Intersect first. A long pause split between boxes may be shorter than
    // one second inside either box. Later appends cannot change a fixed WAV.
    let lo = 0, hi = this.runs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.runs[mid].end <= start) lo = mid + 1;
      else hi = mid;
    }
    const pieces = [];
    let next = start, length = 44;
    const keepUntil = stop => {
      if (stop <= next) return;
      const size = (stop - next) * 2;
      pieces.push({offset:44 + (next-start)*2, from:length, to:length+size});
      length += size;
    };
    for (let i = lo; i < this.runs.length && this.runs[i].start < end; i++) {
      const left = Math.max(start, this.runs[i].start);
      const right = Math.min(end, this.runs[i].end);
      if (right - left < this.rate) continue;
      keepUntil(left + this.keep);
      next = right;
    }
    if (!pieces.length) return source;
    keepUntil(end);
    const head = Buffer.from(header);
    head.writeUInt32LE(length - 8, 4);
    head.writeUInt32LE(length - 44, 40);
    return {
      length,
      stream(first = 0, last = length - 1) {
        return Readable.from((async function* () {
          if (first < 44) yield head.subarray(first, last + 1);
          for (const {offset, from, to} of pieces) {
            if (from > last) break;
            if (first >= to) continue;
            yield* source.stream(offset + Math.max(first - from, 0),
              offset + Math.min(last + 1, to) - from - 1);
          }
        })());
      }
    };
  }
}

// Cache only the index, for as long as the original in-memory legacy clip lives.
const legacyIndexes = new WeakMap();
function compactLegacy(wav, source) {
  if (wav.length < 44 || wav.length % 2 || wav.toString('latin1',0,4) !== 'RIFF' ||
      wav.toString('latin1',8,16) !== 'WAVEfmt ' || wav.toString('latin1',36,40) !== 'data' ||
      wav.readUInt32LE(16) !== 16 || wav.readUInt16LE(20) !== 1 ||
      wav.readUInt16LE(22) !== 1 || wav.readUInt16LE(34) !== 16 ||
      wav.readUInt32LE(40) !== wav.length - 44) return source;
  const rate = wav.readUInt32LE(24);
  const samples = (wav.length - 44)/2;
  if (rate < 8000 || rate > 192000 || samples < rate) return source;
  let index = legacyIndexes.get(wav);
  if (!index) {
    index = new ZeroIndex(rate);
    index.append(wav.subarray(44));
    legacyIndexes.set(wav, index);
  }
  return index.compact(source, wav.subarray(0,44), 0, samples);
}

module.exports = {ZeroIndex, compactLegacy};
