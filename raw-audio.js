'use strict';

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {Readable} = require('node:stream');
const {ZeroIndex} = require('./review-audio');

const rate = 16000;
const maxChunkBytes = 1024 * 1024;
const maxDiskBytes = 1024 * 1024 * 1024;
let reservedBytes = 0;

function validSession(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

function audioError(message, retryable = false) {
  return Object.assign(new Error(message), {audioError: true, retryable});
}

// The live room owns the file handle. On POSIX the name disappears as soon as
// the file is open; the OS reclaims the audio even after an unclean exit.
async function newFile() {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'subtitle-live-pcm-'));
  const file = path.join(directory, 'recording.pcm');
  let handle;
  try {
    handle = await fsp.open(file, 'wx+', 0o600);
    if (process.platform !== 'win32') {
      await fsp.unlink(file);
      await fsp.rmdir(directory);
    }
    return {handle, directory: process.platform === 'win32' ? directory : null};
  } catch (err) {
    await handle?.close();
    await fsp.rm(directory, {recursive:true, force:true});
    throw err;
  }
}

async function closeFile(recording) {
  try { await recording.handle.close(); }
  finally {
    if (recording.directory) await fsp.rm(recording.directory, {recursive:true, force:true});
  }
}

async function readAt(handle, position, count) {
  const buffer = Buffer.allocUnsafe(count);
  let n = 0;
  while (n < count) {
    const {bytesRead} = await handle.read(buffer, n, count - n, position + n);
    if (!bytesRead) throw new Error('Incomplete recorded audio');
    n += bytesRead;
  }
  return buffer;
}

function waveHeader(dataBytes) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(dataBytes, 40);
  return header;
}

function waveDescriptor(handle, start, end) {
  if (start >= end) return null;
  const header = waveHeader((end - start) * 2);
  const length = header.length + (end - start) * 2;
  return {
    length,
    stream(first = 0, last = length - 1) {
      return Readable.from((async function* () {
        if (first < header.length) yield header.subarray(first, Math.min(header.length, last + 1));
        for (let i = Math.max(first, header.length); i <= last;) {
          const size = Math.min(64 * 1024, last - i + 1);
          yield await readAt(handle, start * 2 + i - header.length, size);
          i += size;
        }
      })());
    },
    async buffer() {
      return Buffer.concat([header, await readAt(handle, start * 2, length - header.length)], length);
    }
  };
}

function validateChunk(session,start,pcm,runStarts=[]) {
  if (!validSession(session) || !Number.isSafeInteger(start) || start < 0 ||
      !Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || pcm.length > maxChunkBytes) {
    throw audioError('録音データの形式または送信サイズを確認してください。');
  }
  const end = start + pcm.length/2;
  if (!Array.isArray(runStarts) || runStarts.some((at,i) =>
      !Number.isSafeInteger(at) || at < start || at >= end || (i && at <= runStarts[i-1]))) {
    throw audioError('録音の再開位置を確認してください。');
  }
}

function createRawAudioStore() {
  const recordings = new Map();
  let busy = false;
  let disposed = false;
  let used = 0;

  async function append(session, start, pcm, runStarts=[]) {
    if (disposed) throw audioError('ルームが終了しました。');
    validateChunk(session,start,pcm,runStarts);
    if (busy) throw audioError('録音を保存中です。再送してください。', true);
    let recording = recordings.get(session);
    const previousEnd = recording?.end || 0;
    if (start > previousEnd) {
      const err = audioError('先の録音が未着です。続きから再送してください。', true);
      err.end = previousEnd;
      throw err;
    }
    const overlapBytes = Math.min(pcm.length, (previousEnd - start) * 2);
    const extra = pcm.length - overlapBytes;
    if (reservedBytes + extra > maxDiskBytes) throw audioError('共有録音の保存容量が満杯です。', true);
    if (!recording && recordings.size >= 256) throw audioError('このルームの録音セッション数が上限に達しました。');
    let wake;
    busy = new Promise(resolve => { wake = resolve; });
    reservedBytes += extra;
    try {
      if (!recording) {
        recording = {...await newFile(), end:0, assigned:0, runStarts:[], zeros:new ZeroIndex()};
        if (disposed) {
          await closeFile(recording);
          throw audioError('ルームが終了しました。');
        }
        recordings.set(session, recording);
      }
      if (overlapBytes) {
        const previous = await readAt(recording.handle, start * 2, overlapBytes);
        if (!pcm.subarray(0, overlapBytes).equals(previous)) throw audioError('既存の録音と再送内容が一致しません。');
      }
      let n = overlapBytes;
      while (n < pcm.length) {
        const {bytesWritten} = await recording.handle.write(pcm, n, pcm.length - n, start * 2 + n);
        if (!bytesWritten) throw new Error('Could not store audio');
        n += bytesWritten;
      }
      if (disposed) throw audioError('ルームが終了しました。');
      // Commit metadata for the newly accepted samples only. A retry of an
      // already stored prefix cannot change a replay in progress.
      if (extra) {
        recording.zeros.append(pcm.subarray(overlapBytes));
        for (const at of runStarts) if (at >= previousEnd) recording.runStarts.push(at);
      }
      used += extra;
      recording.end += extra / 2;
      return recording.end;
    } catch (err) {
      reservedBytes -= extra;
      // No ACK was issued; retries write from the previously accepted endpoint.
      if (err.audioError) throw err;
      throw audioError('録音を保存できませんでした。未送信の音を保持して再送してください。', true);
    } finally { busy = false; wake(); }
  }

  function normalizeRange(input, text) {
    const {session, start, end, playStart, silenceOnly} = input || {};
    if (!validSession(session) || ![start, end, playStart].every(Number.isSafeInteger) ||
      start < 0 || playStart < start || playStart > end || typeof silenceOnly !== 'boolean' ||
      (end > start && playStart === end && !silenceOnly)) {
      throw audioError('箱の録音範囲を確認してください。');
    }
    if (start === end && !text.trim()) throw audioError('箱に原稿も音声もありません。');
    const quiet = silenceOnly && !text.trim();
    let audibleStart = playStart;
    if (silenceOnly) audibleStart = quiet ? end : start;
    return {session, start, end, playStart:audibleStart, silenceOnly:quiet};
  }
  return {
    append, normalizeRange, validateChunk,
    pendingWrite() { return busy; },
    end(session) { return recordings.get(session)?.end || 0; },
    checkPosition(range, mustBeStored=true) {
      const recording = recordings.get(range.session);
      if (range.start !== (recording?.assigned || 0)) throw audioError('録音の割り当て順を確認してください。');
      if (mustBeStored && range.end > (recording?.end || 0)) throw audioError('箱の録音を受信中です。', true);
    },
    assign(range) {
      const recording = recordings.get(range.session);
      if (recording) recording.assigned = range.end;
    },
    async state() {
      await busy;
      return Array.from(recordings, ([session, {end, assigned}]) => ({session,end,assigned}));
    },
    contextWave(range, length) {
      const recording = recordings.get(range.session);
      if (!recording || range.end <= range.playStart) return null;
      let start = Math.max(0, range.playStart - rate/2);
      let end = Math.min(recording.end, range.end + rate/2);
      // A desk page keeps the same PCM file across stop/start. Restrict only
      // the added context; the desk may have deliberately joined two takes.
      for (const at of recording.runStarts) {
        if (at <= range.playStart) start = Math.max(start, at);
        else if (at >= range.end) {
          end = Math.min(end, at);
          break;
        }
      }
      if (length !== undefined) {
        // The first HTTP range snapshots the available trailing context. Keep
        // its RIFF header and sample range stable as the live recording grows.
        if (!Number.isSafeInteger(length) || length % 2 || length < 44 + (range.end - start)*2 ||
            length > 44 + (end - start)*2) throw new RangeError('Invalid contextual WAV length');
        end = start + (length - 44)/2;
      }
      return waveDescriptor(recording.handle, start, end);
    },
    wave(range, raw = false, compact = false) {
      const recording = recordings.get(range.session);
      if (!recording) return null;
      const start = raw ? range.start : range.playStart;
      const wav = waveDescriptor(recording.handle, start, range.end);
      return wav && compact && !raw
        ? recording.zeros.compact(wav, waveHeader(wav.length - 44), start, range.end)
        : wav;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const recording of recordings.values()) {
        closeFile(recording).catch(() => {});
      }
      recordings.clear();
      reservedBytes -= used;
    }
  };
}

module.exports = {createRawAudioStore};
