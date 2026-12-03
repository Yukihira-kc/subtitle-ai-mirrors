'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGeminiReview, GeminiKeyCheckError } = require('../gemini-review');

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

function keyCheck(get) {
  const requests = [];
  const client = {models: {get(request) {
    requests.push(request);
    return get(request, requests.length);
  }}};
  return {review:createGeminiReview('secret-key-fixture', {client}), requests};
}

test('Geminiのキー確認はモデル情報だけを取得し、初回で応答すれば一度で終了する', async () => {
  const {review, requests} = keyCheck(async () => ({name:'models/gemini-3.1-flash-lite'}));
  await review.validateKey();
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.model, 'gemini-3.1-flash-lite');
  assert.equal(request.config.httpOptions.timeout, 8000);
  assert.equal(request.config.httpOptions.retryOptions.attempts, 1);
  assert.ok(request.config.abortSignal instanceof AbortSignal);
  assert.ok(!('contents' in request));
});

test('Googleの期限エラーは一度再試行し、2回目のメタデータ応答で有効化できる', async () => {
  for (const timeout of [
    new DOMException('deadline','TimeoutError'),
    // The SDK's own HTTP deadline aborts its per-request controller.
    new DOMException('request was aborted','AbortError'),
    Object.assign(new Error('deadline'), {status:504}),
  ]) {
    const {review, requests} = keyCheck(async (_request, attempt) => {
      if (attempt === 1) throw timeout;
      return {name:'models/gemini-3.1-flash-lite'};
    });
    await review.validateKey();
    assert.deepEqual(requests.map(({config})=>config.httpOptions.timeout), [8000,16000]);
    assert.ok(requests.every(({model,config})=>model==='gemini-3.1-flash-lite' && config.httpOptions.retryOptions.attempts===1));
    assert.notEqual(requests[0].config.abortSignal, requests[1].config.abortSignal);
  }
});

test('各試行のタイマーが失効すると、別の期限で再確認し、2回失敗で安全なエラーを返す', async t => {
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    const timer = new AbortController();
    deadlines.push(ms);
    queueMicrotask(()=>timer.abort(new DOMException('secret-key-fixture','TimeoutError')));
    return timer.signal;
  });
  const {review, requests} = keyCheck(({config:{abortSignal}}) => new Promise((resolve,reject) => {
    if (abortSignal.aborted) reject(abortSignal.reason);
    else abortSignal.addEventListener('abort',()=>reject(abortSignal.reason),{once:true});
  }));
  await assert.rejects(review.validateKey(), error => {
    assert.ok(error instanceof GeminiKeyCheckError);
    assert.match(error.message, /時間|タイムアウト/);
    assert.doesNotMatch(error.message, /secret-key-fixture/);
    return true;
  });
  assert.deepEqual(deadlines, [8000,16000]);
  assert.equal(requests.length, 2);
});

test('Geminiのキー確認のキャンセルは、開始前でも通信中でも次のリクエストを出さない', async () => {
  const closed = new AbortController();
  closed.abort();
  const before = keyCheck(async ()=>{throw new Error('呼び出し前に中止されるはず');});
  await assert.rejects(before.review.validateKey(closed.signal));
  assert.equal(before.requests.length, 0);

  const switching = new AbortController();
  const during = keyCheck(async () => {
    switching.abort();
    // Some transports report a timeout even after the caller has cancelled.
    throw new DOMException('network timeout','TimeoutError');
  });
  await assert.rejects(during.review.validateKey(switching.signal));
  assert.equal(during.requests.length, 1);
});

test('Googleの拒否や未知のエラーは生のキー・詳細を伏せ、拒否理由ごとに案内する', async () => {
  const replies = new Map();
  for (const status of [400,401,403,404,429,500,503,undefined]) {
    const cause = Object.assign(new Error('upstream-details secret-key-fixture'),{status});
    const {review,requests} = keyCheck(async ()=>{throw cause;});
    await assert.rejects(review.validateKey(), error => {
      assert.ok(error instanceof GeminiKeyCheckError);
      assert.match(error.message, /[ぁ-んァ-ン一-龯]/);
      assert.doesNotMatch(error.message, /secret-key-fixture|upstream-details/);
      replies.set(status,error.message);
      return true;
    });
    assert.equal(requests.length,1,'Google HTTP '+status);
  }
  assert.notEqual(replies.get(403),replies.get(404));
  assert.notEqual(replies.get(429),replies.get(401));
  assert.notEqual(replies.get(404),replies.get(undefined));
});

test('キー無効の判定にはGoogleの理由コードを使い、応答が壊れた場合は通過させない', async () => {
  const sensitive = 'upstream-details secret-key-fixture';
  const errorBody = JSON.stringify({error:{message:sensitive,details:[{reason:'API_KEY_INVALID',metadata:{debug:sensitive}}]}});
  for (const [reply,message] of [
    [async ()=>{throw Object.assign(new Error(errorBody),{status:400});}, /GoogleがAPIキーを無効.*400/],
    [async ()=>{throw new SyntaxError(sensitive);}, /応答を読み取れません/],
    [async ()=>({debug:sensitive}), /モデル名/],
    [async ()=>({name:'    ',debug:sensitive}), /モデル名/],
  ]) {
    const {review,requests}=keyCheck(reply);
    await assert.rejects(review.validateKey(),error=>{
      assert.ok(error instanceof GeminiKeyCheckError);
      assert.match(error.message,message);
      assert.doesNotMatch(error.message,/upstream-details|secret-key-fixture/);
      return true;
    });
    assert.equal(requests.length,1);
  }
});

test('HTTP 400はGoogleの応答形式や理由に応じて案内し、応答の原文を表示しない', async () => {
  const secret = 'upstream-details secret-key-fixture';
  const cases = [
    [[{error:{details:[{reason:'API_KEY_INVALID', metadata:{debug:secret}}]}}], /APIキーを無効/],
    [{error:{message:'API key not valid. '+secret}}, /APIキーを無効/],
    [{error:{details:[{reason:'API_KEY_IP_ADDRESS_BLOCKED', metadata:{debug:secret}}]}}, /IPアドレス/],
    [{error:{status:'FAILED_PRECONDITION',message:'User location is not supported for the API use. '+secret}}, /対応地域外/],
    [{error:{status:'FAILED_PRECONDITION',message:'This API is not available in your current location. '+secret}}, /対応地域外/],
    [{error:{status:'FAILED_PRECONDITION',message:'Free tier is not available in your country. '+secret}}, /無料枠/],
    [{error:{details:[{reason:'BILLING_DISABLED'}],message:secret}}, /請求設定/],
    [{error:{details:[{fieldViolations:[{field:'name',description:secret}]}]}}, /モデル指定/],
    [{error:{status:'INVALID_ARGUMENT',message:secret}}, /INVALID_ARGUMENT/],
    [{error:{status:'FAILED_PRECONDITION',message:secret}}, /FAILED_PRECONDITION/],
    [{error:{status:secret,message:secret}}, /HTTP 400/],
  ];
  for (const [body,expected] of cases) {
    const {review,requests}=keyCheck(async () => {
      throw Object.assign(new Error(JSON.stringify(body)),{status:400});
    });
    await assert.rejects(review.validateKey(),error=>{
      assert.ok(error instanceof GeminiKeyCheckError);
      assert.match(error.message,expected);
      assert.doesNotMatch(error.message,/upstream-details|secret-key-fixture/);
      return true;
    });
    assert.equal(requests.length,1);
  }
});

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
