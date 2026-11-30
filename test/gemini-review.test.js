'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGeminiReview } = require('../gemini-review');

function wav(rate, samples) {
  const buffer = Buffer.alloc(44 + samples.length * 2);
  buffer.write('RIFF');
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples.length * 2, 40);
  for (const [index, value] of samples.entries()) buffer.writeInt16LE(value, 44 + index * 2);
  return buffer;
}

function fixture(chunks, files) {
  const requests = [];
  const client = { files, models: { async *generateContentStream(options) {
    requests.push(options);
    yield *chunks;
  } } };
  return { requests, review: createGeminiReview('fixture-key', { client }) };
}

test('Gemini receives editorial instructions and source text with the original 16 kHz WAV', async () => {
  const { review, requests } = fixture([
    { text: 'ここは' }, {}, { text: '校正済み\n字幕です。', candidates: [{ finishReason: 'STOP' }] },
  ]);
  const audio = wav(16000, [50, -100, 100]);
  const signal = new AbortController().signal;
  assert.equal(await review({audio, text: 'ここは\n認識文です。', signal}), 'ここは校正済み\n字幕です。');
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(request.contents, [{
    role: 'user',
    parts: [
      { inlineData: { mimeType: 'audio/wav', data: audio.toString('base64') } },
      { text: 'Azure音声認識文:\nここは\n認識文です。' },
    ],
  }]);
  const instruction=request.config.systemInstruction;
  assert.match(instruction,/添付音声を直接聞き/);
  assert.match(instruction,/意味を持たないつなぎ言葉.*削って/);
  assert.match(instruction,/「あの資料」の「あの」.*意味のある表現は残/);
  assert.match(instruction,/明確に言い直したら.*訂正後の内容だけを残/);
  assert.match(instruction,/聞き取れない箇所は推測せず［聞き取り不明］/);
  assert.match(instruction,/修正後の字幕テキストのみ/);
  assert.equal(request.config.abortSignal, signal);
  assert.equal(request.config.responseMimeType, 'text/plain');
  assert.equal(request.config.maxOutputTokens, 2048);
  assert.equal(request.config.automaticContinuation, false);
  assert.equal(request.config.httpOptions.retryOptions.attempts, 1);
});

test('48 kHz and 44.1 kHz desk recordings are normalized to 16 kHz mono without changing the stored clip', async () => {
  const { review, requests } = fixture([{ text: '字幕', candidates: [{finishReason:'STOP'}] }]);
  for (const [rate, samples, expected] of [
    [48000, [100, -100, 300, 900, 600, -300], [100, 400]],
    [44100, Array(441).fill(-432), Array(160).fill(-432)],
  ]) {
    const audio = wav(rate, samples);
    const original = Buffer.from(audio);
    await review({ audio, text: '字幕' });
    assert.deepEqual(audio, original);
    const normalized = Buffer.from(requests.at(-1).contents[0].parts[0].inlineData.data, 'base64');
    assert.deepEqual(normalized, wav(16000, expected));
  }
});

test('Invalid input and abort are rejected before starting the Gemini request', async () => {
  const { review, requests } = fixture([{ text: '字幕' }]);
  const audio = wav(16000, [50, -100]);
  const stereo = Buffer.from(audio);
  stereo.writeUInt16LE(2, 22);
  await assert.rejects(review({audio: stereo, text: '字幕'}), /音声形式/);
  await assert.rejects(review({audio: audio.subarray(0, -2), text: '字幕'}), /音声形式/);
  await assert.rejects(review({audio, text: '  '}), /認識文/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(review({audio, text: '字幕', signal: controller.signal}), {name: 'AbortError'});
  assert.equal(requests.length, 0);
});

test('Gemini output that is empty, blocked, stopped early or too long is never returned as a correction', async () => {
  const request = { audio: wav(16000, [50, -100]), text: '字幕' };
  await assert.rejects(fixture([{ text: ' ' }]).review(request), /空/);
  await assert.rejects(fixture([{ promptFeedback: { blockReason: 'SAFETY' } }]).review(request), /完了/);
  await assert.rejects(fixture([
    { text: '途中の' }, { text: '校正', candidates: [{ finishReason: 'MAX_TOKENS' }] },
  ]).review(request), /完了/);
  await assert.rejects(fixture([{ text: '途中で切れた字幕' }]).review(request), /完了/);
  await assert.rejects(fixture([{ text: 'あ'.repeat(16001) }]).review(request), /長すぎ/);
});

test('辞書は1回だけUTF-8で登録し、各箱の校閲には同じファイルURIを添える', async () => {
  const text = '字幕連係\tじまくれんけい\n青葉台\tあおばだい';
  const name = 'files/test-dictionary';
  const uri = 'https://generativelanguage.googleapis.com/v1beta/'+name;
  const expirationTime = new Date(Date.now()+3600000).toISOString();
  const uploads = [], polls = [];
  const files = {
    async upload(parameters) { uploads.push(parameters); return {state:'PROCESSING', name}; },
    async get(parameters) { polls.push(parameters); return {state:'ACTIVE', uri, expirationTime}; },
  };
  const {review, requests} = fixture([{text:'字幕', candidates:[{finishReason:'STOP'}]}], files);
  const dictionary = await review.registerDictionary(text);
  assert.deepEqual(dictionary, {uri, expiresAt:Date.parse(expirationTime)});
  assert.equal(polls.length,1);
  assert.equal(polls[0].name,name);
  assert.ok(uploads[0].config.abortSignal instanceof AbortSignal);
  assert.equal(polls[0].config.abortSignal, uploads[0].config.abortSignal);
  const data = {audio:wav(16000,[10,-10]), text:'音声認識文'};
  await review(data);
  await review({...data,dictionary});
  await review({...data,dictionary});
  assert.equal(uploads.length,1);
  assert.equal(uploads[0].file.type,'text/plain');
  assert.deepEqual(Buffer.from(await uploads[0].file.arrayBuffer()), Buffer.from(text,'utf8'));
  const [plain,...withDictionary] = requests;
  assert.equal(plain.contents[0].parts.length,2);
  assert.ok(!plain.config.systemInstruction.includes('辞書'));
  for (const request of withDictionary) {
    assert.deepEqual(request.contents[0].parts, [...plain.contents[0].parts, {fileData:{fileUri:uri,mimeType:'text/plain'}}]);
    assert.ok(request.config.systemInstruction.startsWith(plain.config.systemInstruction));
    assert.match(request.config.systemInstruction,/音声と文意/);
    assert.ok(!JSON.stringify(request).includes('青葉台'));
  }
});

test('処理失敗・有効期限やURIの欠落した辞書を登録済みとして返さない', async () => {
  const uri = 'https://generativelanguage.googleapis.com/v1beta/files/test';
  for (const response of [
    {state:'FAILED'}, {state:'PROCESSING'}, {state:'ACTIVE',uri},
    {state:'ACTIVE',uri,expirationTime:'2000-01-01T00:00:00Z'},
    {state:'ACTIVE', expirationTime:new Date(Date.now()+60000).toISOString()},
  ]) {
    const {review} = fixture([], {async upload(){return response;}});
    await assert.rejects(review.registerDictionary('例\tれい'), /辞書を登録/);
  }
});

test('音声を引き継いだ箱は一次認識が空でも同じ16 kHz音声をGeminiに渡す', async () => {
  const {review,requests} = fixture([{text:'発言',candidates:[{finishReason:'STOP'}]}]);
  const audio = wav(16000,[-30,24,1500,982]);
  assert.equal(await review({audio,text:'',continuityAudio:true}),'発言');
  assert.equal(requests.length,1);
  assert.deepEqual(Buffer.from(requests[0].contents[0].parts[0].inlineData.data,'base64'),audio);
  assert.match(requests[0].contents[0].parts[1].text,/一次認識文がありません/);
  assert.match(requests[0].config.systemInstruction,/断片から語句を推測/);
});
