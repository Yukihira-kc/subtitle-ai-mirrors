'use strict';
const {boxRecognition} = require('./comparison-log');
const {Readable} = require('node:stream');
const {createRawAudioStore} = require('./raw-audio');
const {compactLegacy} = require('./review-audio');

const maxClipBytes = 8 * 1024 * 1024;
const totalLimit = 96 * 1024 * 1024;
let bytesInUse = 0;
const replayClips = new Map();

module.exports = function createBoxes(broadcast, {mode='standard', ai, canJoinDesk, onLeaveDesk}={}) {
  const byId = new Map(), byKey = new Map();
  const recordings = ai ? createRawAudioStore() : null;
  let desk = null;
  let publishingTail = false;
  function audioInfo(box) {
    if (!box?.audioRange) return {audio:!!box?.clip,rawAudio:false};
    const {start,end,playStart} = box.audioRange;
    return {audio:end > playStart,rawAudio:end > start};
  }
  function findVersion(id, version) {
    const box = byId.get(id);
    return box?.version === version ? box : null;
  }
  function audioFailure(reply, error) {
    reply({ok:false,retryable:!!error.retryable,
      error:error.audioError ? error.message : '録音データを確認してください。',
      ...(Number.isSafeInteger(error.end) && {end:error.end})});
  }
  async function publishRange(socket,data,reply) {
    const {key,text,version,forReview,pcmTail} = data;
    if (forReview !== true || data.clip != null)
      return reply({ok:false,retryable:false,error:'箱の送信形式を確認してください。'});
    let ownsPublish = false;
    try {
      const range = recordings.normalizeRange(data.audioRange,text);
      const box = byKey.get(key);
      if (box) {
        const saved = box.audioRange;
        if (!saved || saved.session !== range.session || saved.start !== range.start ||
            saved.end !== range.end || saved.playStart !== range.playStart ||
            saved.silenceOnly !== range.silenceOnly || box.text !== text || box.version !== version) {
          return reply({ok:false,retryable:false,error:'同じ送信番号の原稿または音声範囲が一致しません。'});
        }
      } else {
        recordings.checkPosition(range,pcmTail == null);
      }
      let skipReason = null;
      if (range.start === range.end) skipReason = 'no-audio';
      else if (range.silenceOnly) skipReason = 'silence';
      else if (44 + (range.end-range.playStart)*2 > maxClipBytes) skipReason = 'too-long';
      if (!box && !skipReason && !ai.available)
        return reply({ok:false,retryable:false,error:'デスクでGemini APIキーを設定してください。'});

      if (pcmTail != null) {
        recordings.validateChunk(range.session,pcmTail.start,pcmTail.pcm,pcmTail.runStarts);
        const tailEnd = pcmTail.start + pcmTail.pcm.length/2;
        if (pcmTail.start > range.end || tailEnd < range.end ||
            (box && tailEnd > recordings.end(range.session))) {
          return reply({ok:false,retryable:false,error:'同時に送る録音と箱の末尾が一致しません。'});
        }
        publishingTail = ownsPublish = true;
        // A background upload may already be committing part of the same bytes.
        // Finish it first, then append() verifies the overlap before writing the rest.
        const pending = recordings.pendingWrite();
        if (pending) await pending;
        if (desk !== socket.id) return reply({ok:false,error:'デスクの接続を確認してください'});
        await recordings.append(range.session,pcmTail.start,pcmTail.pcm,pcmTail.runStarts);
        if (desk !== socket.id) return reply({ok:false,error:'デスクの接続を確認してください'});
      }
      if (!box) {
        recordings.checkPosition(range);
        if (!skipReason && !ai.available)
          return reply({ok:false,retryable:false,error:'デスクでGemini APIキーを設定してください。'});
        const newBox = {id:byId.size+1,owner:null,sent:false,text,version,approx:!!data.approx,audioRange:range};
        byId.set(newBox.id,newBox); byKey.set(key,newBox);
        recordings.assign(range);
        ai.accept({id:newBox.id,version,text,approx:newBox.approx,
          recognition:boxRecognition(data.recognition),skipReason});
      }
      return reply({ok:true,pcmEnd:recordings.end(range.session)});
    } catch (error) { return audioFailure(reply,error); }
    finally { if (ownsPublish) publishingTail = false; }
  }
  function metadata(box) {
    const { clip, audioRange, ...data } = box;
    return { ...data, audio:!!clip, ...(audioRange && audioInfo(box)), ...ai?.status(box.id) };
  }
  function update(box) { broadcast().emit('box', metadata(box)); }
  function release(box) {
    replayClips.delete(box);
    bytesInUse -= box.clip?.length || 0;
    box.clip = null;
  }
  function leaveDesk(socket) {
    if (desk !== socket.id) return false;
    desk = null;
    onLeaveDesk?.();
    return true;
  }
  function held(role) {
    return [...byId.values()].find(box => box.owner === role && !box.sent);
  }
  return {
    list() { return [...byId.values()].map(metadata); },
    held,
    get deskId() { return desk; },
    isDesk(socketId) { return desk === socketId; },
    finish(box) { if (box) { box.sent = true; release(box); update(box); } },
    refresh(id) { const box=byId.get(id);if(box)update(box); },
    retainReplay(id) {
      const box=byId.get(id);
      if(box?.clip)replayClips.set(box,()=>{release(box);update(box);ai.refresh(id);});
    },
    audioInfo(id, version) { return audioInfo(findVersion(id,version)); },
    clip(id, version) { return findVersion(id,version)?.clip || null; },
    async readAiClip(id, version) {
      const box = findVersion(id,version);
      if (!box?.audioRange) return box?.clip || null;
      const wav = recordings.wave(box.audioRange);
      return wav && wav.length <= maxClipBytes ? wav.buffer() : null;
    },
    openClip(id, version, raw=false, context=false, length, compact=false) {
      const box = findVersion(id,version);
      const normalReview = ai && compact && !raw && !context;
      if (box?.audioRange) {
        if (context && !raw) return recordings.contextWave(box.audioRange,length);
        return recordings.wave(box.audioRange,raw,normalReview);
      }
      const clip = box?.clip;
      if (!clip) return null;
      const source = {length:clip.length, stream:(first=0,last=clip.length-1)=>
        Readable.from([clip.subarray(first,last+1)])};
      return normalReview ? compactLegacy(clip, source) : source;
    },
    dispose() { recordings?.dispose(); for (const box of byId.values()) release(box); byId.clear(); byKey.clear(); },
    connect(socket) {
      socket.on('joinDesk', (_, reply) => {
        if (typeof reply !== 'function') return;
        if (canJoinDesk && !canJoinDesk(socket)) return reply({ok:false,error:'校閲担当として接続中です。'});
        if (desk && desk !== socket.id) return reply({ok:false,error:'デスクは接続中です'});
        desk = socket.id;
        reply({ok:true,mode,comparisonLogAvailable:!!ai,...(recordings && {audioContinuity:1})});
      });
      socket.on('leaveDesk', (_, reply) => {
        if (typeof reply === 'function') reply({ok:leaveDesk(socket)});
      });
      socket.on('disconnect', () => leaveDesk(socket));
      if (recordings) {
        socket.on('deskPcmState', async (_, reply) => {
          if (typeof reply !== 'function') return;
          if (desk !== socket.id) return reply({ok:false,error:'デスクの接続を確認してください'});
          const sessions = await recordings.state();
          if (desk !== socket.id) return reply({ok:false,error:'デスクの接続を確認してください'});
          reply({ok:true,sessions});
        });
        socket.on('deskPcm', async (data, reply) => {
          if (typeof reply !== 'function') return;
          if (desk !== socket.id) return reply({ok:false,error:'デスクの接続を確認してください'});
          try {
            const end = await recordings.append(data?.session,data?.start,data?.pcm,data?.runStarts);
            reply({ok:true,end});
          } catch (error) { audioFailure(reply,error); }
        });
      }
      socket.on('publishBox', (data, reply) => {
        if (typeof reply !== 'function') return;
        if (desk !== socket.id) return reply({ok:false,error:'デスクの接続を確認してください'});
        const {key, text, version, approx, clip, forReview} = data || {};
        if (typeof key !== 'string' || !key || key.length > 128 || typeof text !== 'string' ||
          text.length > 16000 || !Number.isSafeInteger(version) || version < 1 ||
          (clip != null && (!Buffer.isBuffer(clip) || clip.length < 44 || clip.length > maxClipBytes))) {
          return reply({ok:false,...(ai&&{retryable:false}),error:'ボックスの内容または音声サイズを確認してください'});
        }
        if (publishingTail) return reply({ok:false,retryable:true,error:'先の箱の録音を保存中です。'});
        if (ai && data.audioRange != null) return publishRange(socket,data,reply);
        if (data.pcmTail != null) return reply({ok:false,retryable:false,error:'箱の送信形式を確認してください。'});
        let box = byKey.get(key);
        if (ai) {
          if (box?.audioRange) return reply({ok:false,retryable:false,error:'同じ送信番号の音声範囲が一致しません。'});
          if (box) return reply({ok:true});
          if (!ai.available) return reply({ok:false,retryable:false,error:'デスクでGemini APIキーを設定してください。'});
          if (forReview!==true || !clip || !text.trim())
            return reply({ok:false,retryable:false,error:'箱の原稿と対応する録音が必要です。'});
        }
        if (box && (box.sent || version <= box.version)) return reply({ok:true});
        const additional = (clip?.length || 0) - (box?.clip?.length || 0);
        while (bytesInUse + additional > totalLimit && replayClips.size) replayClips.values().next().value();
        if (bytesInUse + additional > totalLimit)
          return reply({ok:false,error:ai?'共有音声に空きがありません。校閲で次の箱を取得すると、以前の箱の音声を解放できます。':'共有音声の空き待ちです。取得済みの原稿を送信してください'});
        if (!box) {
          box = {id:byId.size+1, owner:null, sent:false};
          byId.set(box.id, box); byKey.set(key, box);
        }
        release(box);
        Object.assign(box, {text, version, approx:!!approx, clip});
        bytesInUse += clip?.length || 0;
        if (ai) ai.accept({id:box.id,version,text,approx:box.approx,recognition:boxRecognition(data.recognition)});
        else update(box);
        reply({ok:true});
      });
      socket.on('claim', (data, reply) => {
        if (typeof reply !== 'function') return;
        const box = byId.get(data?.id), role = socket.data.role;
        if (ai || !role || !box || box.sent || (box.owner && box.owner !== role) || (held(role) && held(role) !== box))
          return reply({ok:false,error:'このボックスは取得できません'});
        box.owner = role;
        update(box); reply({ok:true,acquired:box.text});
      });
    }
  };
};
