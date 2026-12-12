'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {on, once} = require('node:events');
const {mkdtemp, readFile, rm, writeFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const {io} = require('socket.io-client');

const root = path.join(__dirname, '..');
const deskKey = 'AIza'+'a'.repeat(35);
const secondRoomKey = 'AIza'+'b'.repeat(35);
const successorKey = 'AIza'+'c'.repeat(35);
const reviewer = {draftProtocol:1, clientId:'complete-ai-test-reviewer'};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

const mockGemini = `
const Module = require('node:module');
const {appendFileSync} = require('node:fs');
const {setTimeout} = require('node:timers/promises');
const {createHash} = require('node:crypto');
const originalLoad = Module._load;
let uploads = 0;
function createGeminiReview(key) {
  const keyDigest = createHash('sha256').update(key).digest('hex');
  const attempts = new Map();
  const review=async ({audio, text, signal, dictionary}) => {
    const digest = createHash('sha256').update(audio).digest('hex');
    appendFileSync(process.env.TEST_GEMINI_CALLS, JSON.stringify({text,digest,keyDigest,dictionaryUri:dictionary?.uri})+'\\n');
    const attempt = (attempts.get(text)||0)+1;
    attempts.set(text,attempt);
    if (text.startsWith('二度停止する原文')) return new Promise(()=>{});
    if ((text==='再試行で復旧する原文' || text==='処理できない原文') && attempt===1) {
      // The provider may resolve after its attempt is canceled.
      await setTimeout(1100);
      appendFileSync(process.env.TEST_GEMINI_STALE,text+'\\n');
      return '期限切れの結果：'+text;
    }
    await setTimeout(5, undefined, {signal});
    if (text==='処理できない原文')
      throw new Error('A private upstream fixture error');
    if (text==='一時エラーの原文' && attempt===1)
      throw Object.assign(new Error('Temporary fixture error'),{status:503});
    return '校正：'+text;
  };
  review.validateKey = async signal => {
    signal?.throwIfAborted();
    if (key==='AIza'+'z'.repeat(35)) throw new Error('Provider rejected: '+key);
  };
  review.registerDictionary = async text => {
    appendFileSync(process.env.TEST_GEMINI_DICTIONARIES,text+'\\n');
    if (text.includes('アップロード失敗')) throw new Error('Provider unavailable: '+key);
    return {uri:'https://mock.invalid/files/'+(++uploads),expiresAt:Date.now()+86400000};
  };
  return review;
}
Module._load = function(request, parent, isMain) {
  if (/^\\.\\/gemini-review(?:\\.js)?$/.test(request))
    return {...originalLoad.call(this, request, parent, isMain), createGeminiReview};
  return originalLoad.call(this, request, parent, isMain);
};
global.fetch = () => { throw new Error('External network is disabled in this test'); };
`;

async function startServer(t, settings = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'complete-ai-test-'));
  const fixture = path.join(directory, 'gemini-mock.cjs');
  const calls = path.join(directory, 'gemini-calls.jsonl');
  const stale = path.join(directory, 'gemini-stale.log');
  const dictionaries = path.join(directory, 'gemini-dictionaries.txt');
  await Promise.all([writeFile(fixture, mockGemini), writeFile(calls, ''), writeFile(stale, ''), writeFile(dictionaries, '')]);
  const processEnv = {
    ...process.env, PORT:'0', ROOM_STORE_PATH:path.join(directory,'rooms.json'),
    GEMINI_API_KEY:'', COMPLETE_AI_ACCESS_CODE:'', GEMINI_REVIEW_TIMEOUT_MS:'',
    TEST_GEMINI_CALLS:calls, TEST_GEMINI_STALE:stale, TEST_GEMINI_DICTIONARIES:dictionaries,
    ...settings,
  };
  const child = spawn(process.execPath, ['--require', fixture, 'server.js'], {cwd:root, env:processEnv});
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.disconnect();
    if (child.exitCode === null && child.signalCode === null) {
      const exiting = once(child, 'exit');
      if (child.kill()) await exiting;
    }
    await rm(directory, {recursive:true, force:true});
  });
  let stderr = '';
  child.stderr.on('data', data => {stderr += data;});
  const [banner] = await once(child.stdout, 'data', {signal:AbortSignal.timeout(4000)})
    .catch(error => {throw new Error('The local server did not start: '+stderr, {cause:error});});
  const url = 'http://127.0.0.1:'+String(banner).match(/port (\d+)/)[1];
  async function room(name, {mode} = {}) {
    const response = await fetch(url+'/ai/api/rooms', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({name,password:'1234',mode}),
    });
    return {status:response.status, ...await response.json()};
  }
  function socket(entry, token = entry.token) {
    const client = io(url,{path:'/ai/socket.io',auth:{roomId:entry.room.id,token},transports:['websocket'],
      autoConnect:false,reconnection:false,forceNew:true});
    sockets.push(client);
    return client;
  }
  async function connect(entry) {
    const client = socket(entry);
    const connected = once(client,'connect',{signal:AbortSignal.timeout(2000)});
    client.connect();
    await connected;
    return client;
  }
  const geminiCalls = async () => (await readFile(calls,'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  async function waitForStaleResult(text) {
    const deadline = Date.now()+3000;
    while (!(await readFile(stale,'utf8')).split('\n').includes(text)) {
      if (Date.now()>=deadline) throw new Error('The canceled provider attempt did not settle');
      await delay(20);
    }
  }
  return {
    url,room,socket,connect,geminiCalls,waitForStaleResult,
    readDictionaries:()=>readFile(dictionaries,'utf8'),
    readRoomStore:()=>readFile(path.join(directory,'rooms.json'),'utf8'),
  };
}

function wave(sample) {
  const dataLength = 6400;
  const audio = Buffer.alloc(44+dataLength);
  audio.write('RIFF',0);audio.writeUInt32LE(36+dataLength,4);audio.write('WAVEfmt ',8);
  audio.writeUInt32LE(16,16);audio.writeUInt16LE(1,20);audio.writeUInt16LE(1,22);
  audio.writeUInt32LE(16000,24);audio.writeUInt32LE(32000,28);
  audio.writeUInt16LE(2,32);audio.writeUInt16LE(16,34);audio.write('data',36);audio.writeUInt32LE(dataLength,40);
  for (let offset=44;offset<audio.length;offset+=2) audio.writeInt16LE(sample,offset);
  return audio;
}

const call = (socket, event, payload) => socket.timeout(2000).emitWithAck(event,payload);
const authorization = token => ({Authorization:'Bearer '+token});
async function joinGeminiDesk(socket, key = deskKey) {
  assert.equal((await call(socket,'joinDesk',{})).ok,true);
  assert.equal((await call(socket,'setGeminiKey',{key})).ok,true);
}
async function waitForBox(socket, match) {
  for await (const [card] of on(socket,'aiReviewBox',{signal:AbortSignal.timeout(4000)})) {
    if (match(card)) return card;
  }
}

test('完全AIルームはキーなしで作成でき、校閲にはデスクのキーが必要', {timeout:8000}, async t => {
  const app = await startServer(t);
  const creation = await fetch(app.url+'/ai/api/rooms/complete-ai', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({name:'完全AIルーム',password:'1234'}),
  });
  assert.equal(creation.status,201);
  const complete = await creation.json();
  assert.equal(complete.room.protected,true);
  assert.equal(complete.room.mode,'complete-ai');
  const listing = await fetch(app.url+'/ai/api/rooms').then(response=>response.json());
  assert.equal(listing.completeAiAvailable,true);
  const standard = await app.room('通常ルーム');
  assert.equal(standard.status,201);
  assert.equal(standard.room.mode,'standard');
  const [desk, editor] = await Promise.all([app.connect(complete),app.connect(complete)]);
  assert.equal((await call(desk,'joinDesk',{})).ok,true);
  assert.equal((await call(editor,'joinReviewer',reviewer)).ok,true);
  assert.equal((await call(editor,'setGeminiKey',{key:deskKey})).ok,false);
  const box = {key:'unconfigured/1',version:1,text:'未設定の原文',clip:wave(250),forReview:true};
  const rejected = await call(desk,'publishBox',box);
  assert.equal(rejected.ok,false);
  assert.equal(rejected.retryable,false);
  assert.equal((await call(desk,'registerGeminiDictionary',{name:'IME.txt',file:Buffer.from('よみ\t氏名')})).ok,false);
  assert.deepEqual(await app.geminiCalls(),[]);
});

test('再試行中の箱を追い越さず、校閲がF1で元の順に一度ずつ取得する', {timeout:12000}, async t => {
  const app = await startServer(t,{
    GEMINI_REVIEW_TIMEOUT_MS:'350',
  });
  const complete = await app.room('完全AI案件',{mode:'complete-ai'});
  const standard = await app.room('通常案件');
  assert.equal(complete.status,201);
  assert.equal(complete.room.mode,'complete-ai');
  assert.equal(complete.room.protected,true);
  assert.equal(standard.room.mode,'standard');

  const denied = app.socket(complete,standard.token);
  const rejected = once(denied,'connect_error',{signal:AbortSignal.timeout(2000)});
  denied.connect();
  assert.equal((await rejected)[0].data.code,'ROOM_AUTH');
  const [desk, editor, other] = await Promise.all([app.connect(complete),app.connect(complete),app.connect(standard)]);
  assert.equal((await call(desk,'register',{key:'A'})).ok,false);
  const admission = await call(editor,'joinReviewer',reviewer);
  assert.equal(admission.mode,'complete-ai');
  assert.equal(admission.aiAcquiredId,0);
  assert.deepEqual(admission.aiBoxes,[]);
  assert.deepEqual(admission.raw,[]);
  await joinGeminiDesk(desk);

  const forwarded = [];
  const publication = new Set();
  let otherEvents = 0;
  editor.on('aiReviewBox',box=>{if (box.delivered) publication.add(box.id);});
  editor.on('reviewItem',item=>forwarded.push(item));
  other.on('aiReviewBox',()=>{otherEvents++;});
  const firstAudio = wave(250), secondAudio = wave(-310);
  const first = {key:'recording/1',version:1,text:'再試行で復旧する原文',clip:firstAudio,forReview:true};
  const second = {key:'recording/2',version:1,text:'次の原文',clip:secondAudio,forReview:true};
  const secondWaiting = waitForBox(editor,card=>card.id===2 && card.aiStatus==='ready' && !card.delivered);
  const firstRetrying = waitForBox(editor,card=>card.id===1 && card.aiStatus==='retrying');
  const allPublished = waitForBox(editor,card=>card.id===2 && card.delivered);
  const acquire = (socket,id,session=admission.session) => call(socket,'takeAiReviewBox',{id,session});

  assert.equal((await call(desk,'publishBox',{...first,clip:null})).ok,false);
  assert.deepEqual(await app.geminiCalls(),[]);
  assert.equal((await call(desk,'publishBox',first)).ok,true);
  assert.equal((await call(desk,'publishBox',first)).ok,true);
  assert.equal((await call(desk,'publishBox',second)).ok,true);
  assert.equal((await call(desk,'claim',{id:1})).ok,false);
  const waiting = await secondWaiting;
  assert.equal(waiting.text,'');
  assert.equal((await acquire(editor,2)).ok,false);
  assert.equal((await firstRetrying).audio,true);
  await allPublished;
  await app.waitForStaleResult(first.text);

  const pending = await call(editor,'joinReviewer',reviewer);
  assert.equal(otherEvents,0);
  assert.deepEqual([...publication],[1,2]);
  assert.deepEqual(forwarded,[]);
  assert.deepEqual(pending.raw,[]);
  assert.equal(pending.reviewDraft.text,'');
  assert.equal(pending.aiAcquiredId,0);
  assert.deepEqual(pending.display.lines,[]);
  assert.deepEqual(pending.waiting,[]);
  assert.deepEqual(pending.aiBoxes.map(box=>box.text),['校正：'+first.text,'校正：'+second.text]);
  const savedCalls = await app.geminiCalls();
  assert.deepEqual(savedCalls,[
    {text:first.text,digest:sha256(firstAudio),keyDigest:sha256(deskKey)},
    {text:second.text,digest:sha256(secondAudio),keyDigest:sha256(deskKey)},
    {text:first.text,digest:sha256(firstAudio),keyDigest:sha256(deskKey)},
  ]);
  assert.equal((await acquire(desk,1)).ok,false);
  assert.equal((await acquire(editor,1,'previous-session')).ok,false);
  assert.equal((await acquire(editor,2)).ok,false);

  const firstAcquisition = await acquire(editor,1);
  assert.equal(firstAcquisition.ok,true);
  assert.equal(firstAcquisition.box.id,1);
  assert.equal(firstAcquisition.box.acquired,true);
  assert.equal((await acquire(editor,1)).ok,true);
  assert.deepEqual(forwarded.map(item=>item.boxId),[1]);
  const released = once(desk,'caption',{signal:AbortSignal.timeout(2000)});
  editor.disconnect();
  await released;
  const successor = await app.connect(complete);
  const nextReviewer = {...reviewer,clientId:'complete-ai-test-successor'};
  const resumed = await call(successor,'joinReviewer',nextReviewer);
  assert.equal(resumed.session,admission.session);
  assert.equal(resumed.aiAcquiredId,1);
  assert.deepEqual(resumed.raw.map(item=>item.text),['校正：'+first.text]);
  assert.equal((await acquire(successor,1)).ok,true);

  const secondItem = once(successor,'reviewItem',{signal:AbortSignal.timeout(2000)});
  assert.equal((await acquire(successor,2)).box.id,2);
  assert.equal((await secondItem)[0].text,'校正：'+second.text);
  const snapshot = await call(successor,'joinReviewer',nextReviewer);
  assert.equal(snapshot.aiAcquiredId,2);
  assert.deepEqual(snapshot.raw.map(item=>item.boxId),[1,2]);
  assert.deepEqual(snapshot.aiBoxes.map(box=>box.acquired),[true,true]);
  assert.deepEqual(snapshot.display.lines,[]);
  for (const [index,audio] of [firstAudio,secondAudio].entries()) {
    const box = snapshot.aiBoxes[index];
    const clip = app.url+'/ai/api/rooms/'+complete.room.id+'/clips/'+box.id+'?version='+box.version;
    assert.equal((await fetch(clip,{headers:authorization(standard.token)})).status,403);
    const playable = await fetch(clip,{headers:authorization(complete.token)});
    assert.equal(playable.status,200);
    assert.deepEqual(Buffer.from(await playable.arrayBuffer()),audio);
  }

  const edited = '手動校閲済み';
  const draft = {...snapshot.reviewDraft,session:snapshot.session,text:edited+'\n校正：'+second.text};
  const sent = await call(successor,'captionAction',{kind:'send',id:'manual-f12',lines:[edited],
    consumed:edited.length+1,draft});
  assert.equal(sent.ok,true);
  const updated = await call(successor,'joinReviewer',nextReviewer);
  assert.deepEqual(updated.display.lines,[edited]);
  assert.equal(updated.reviewDraft.text,'校正：'+second.text);

  assert.equal((await call(other,'joinDesk',{})).ok,true);
  assert.equal((await call(other,'publishBox',{...first,key:'standard/1',forReview:false})).ok,true);
  assert.equal((await call(other,'deskState',{})).boxes.length,1);
  assert.deepEqual(await app.geminiCalls(),savedCalls);
});

test('全文送出は完全AI版の受信済み原稿を一度だけ順に送出する', {timeout:8000}, async t => {
  const app = await startServer(t);
  const [complete, standard] = await Promise.all([
    app.room('全文送出の完全AI案件',{mode:'complete-ai'}),
    app.room('通常版の案件'),
  ]);
  const [desk, editor, other] = await Promise.all([
    app.connect(complete), app.connect(complete), app.connect(standard),
  ]);
  const [admission, standardAdmission] = await Promise.all([
    call(editor,'joinReviewer',reviewer), call(other,'joinReviewer',reviewer),
  ]);
  assert.equal(admission.sendAllAvailable,true);
  assert.equal(standardAdmission.sendAllAvailable,false);

  const request = {
    id:'complete-draft-f12',kind:'send-all',
    draft:{...admission.reviewDraft,session:admission.session,
      text:'\n一行目\n \n二行目\r\n三行目\n四行目\n五行目\n'},
  };
  const denied = await call(other,'captionAction',{...request,draft:{
    ...standardAdmission.reviewDraft,session:standardAdmission.session,text:request.draft.text,
  }});
  assert.equal(denied.ok,false);
  const empty = await call(editor,'captionAction',{...request,id:'empty-f12',
    draft:{...request.draft,text:'\n \n'}});
  assert.equal(empty.ok,false);
  const tooLarge = await call(editor,'captionAction',{...request,id:'large-f12',
    draft:{...request.draft,text:'あ\n'.repeat(10500)}});
  assert.equal(tooLarge.code,'DRAFT_TOO_LARGE');

  await joinGeminiDesk(desk);
  const delivered = waitForBox(editor,box=>box.delivered);
  const original = '送出操作と前後して届いた原稿';
  assert.equal((await call(desk,'publishBox',{
    key:'recording/1',version:1,text:original,clip:wave(250),forReview:true,
  })).ok,true);
  const box = await delivered;
  assert.equal((await call(editor,'takeAiReviewBox',{id:box.id,session:admission.session})).ok,true);

  const sent = await call(editor,'captionAction',request);
  assert.equal(sent.ok,true);
  assert.equal(sent.revision,admission.reviewDraft.revision+1);
  assert.deepEqual(await call(editor,'captionAction',request),sent);

  const updated = await call(editor,'joinReviewer',reviewer);
  assert.deepEqual(updated.display.lines,['一行目','二行目']);
  assert.deepEqual(updated.waiting.map(page=>page.lines),[['三行目','四行目'],['五行目']]);
  assert.equal(updated.reviewDraft.text,'校正：'+original);
  assert.equal(updated.reviewDraft.lastSendId,request.id);
});

test('二度の校閲失敗で原音だけの箱を順に渡し、その取得は編集欄へ追記しない', {timeout:10000}, async t => {
  const app = await startServer(t,{
    GEMINI_REVIEW_TIMEOUT_MS:'350',
  });
  const complete = await app.room('失敗時の完全AI案件',{mode:'complete-ai'});
  assert.equal(complete.status,201);
  const [desk, editor] = await Promise.all([app.connect(complete),app.connect(complete)]);
  assert.equal((await call(desk,'deskState',{})).ok,true);
  await joinGeminiDesk(desk);
  const joined = await call(editor,'joinReviewer',reviewer);
  assert.equal(joined.ok,true);
  const firstAudio = wave(160), secondAudio = wave(270), thirdAudio = wave(-380);
  const sentToEditor = [];
  const editorBoxBroadcasts = [];
  const deskBoxText = new Map();
  const delivered = new Set();
  editor.on('reviewItem',item=>sentToEditor.push(item));
  editor.on('aiReviewBox',box=>{if (box.delivered) delivered.add(box.id);});
  editor.on('box',box=>editorBoxBroadcasts.push(box));
  desk.on('box',box=>deskBoxText.set(box.id,box.text));
  const thirdWaiting = waitForBox(editor,card=>card.id===3 && card.aiStatus==='ready' && !card.delivered);
  const allDelivered = waitForBox(editor,card=>card.id===3 && card.delivered);
  const inputs = [
    {text:'処理できない原文',clip:firstAudio},
    {text:'一時エラーの原文',clip:secondAudio},
    {text:'後続の原文',clip:thirdAudio},
  ];
  for (const [index,input] of inputs.entries()) {
    assert.equal((await call(desk,'publishBox',{...input,key:'failures/'+index,version:1,forReview:true})).ok,true);
  }
  assert.equal((await thirdWaiting).text,'');
  await allDelivered;
  await app.waitForStaleResult(inputs[0].text);

  const pending = await call(editor,'joinReviewer',reviewer);
  assert.deepEqual([...delivered],[1,2,3]);
  assert.deepEqual(editorBoxBroadcasts,[]);
  assert.equal(deskBoxText.get(1),inputs[0].text);
  assert.deepEqual(pending.raw,[]);
  assert.equal(pending.aiAcquiredId,0);
  assert.deepEqual(pending.aiBoxes.map(box=>box.aiStatus),['audio-only','ready','ready']);
  assert.deepEqual(pending.aiBoxes.map(box=>box.text),['','校正：一時エラーの原文','校正：後続の原文']);
  assert.ok(pending.aiBoxes.every(box=>box.audio));
  assert.doesNotMatch(JSON.stringify(pending.aiBoxes),/private upstream|期限切れの結果/);
  const acquire = id=>call(editor,'takeAiReviewBox',{id,session:joined.session});
  assert.equal((await acquire(2)).ok,false);
  const audioOnly = await acquire(1);
  assert.equal(audioOnly.ok,true);
  assert.equal(audioOnly.box.aiStatus,'audio-only');
  assert.equal(audioOnly.box.text,'');
  assert.equal(audioOnly.box.acquired,true);
  assert.equal((await acquire(1)).ok,true);
  const first = await call(editor,'joinReviewer',reviewer);
  assert.equal(first.aiAcquiredId,1);
  assert.deepEqual(first.raw,[]);
  assert.deepEqual(sentToEditor,[]);

  assert.equal((await acquire(2)).ok,true);
  assert.equal((await acquire(3)).ok,true);
  const final = await call(editor,'joinReviewer',reviewer);
  assert.equal(final.aiAcquiredId,3);
  assert.deepEqual(sentToEditor.map(item=>item.boxId),[2,3]);
  assert.deepEqual(final.raw.map(item=>item.text),['校正：一時エラーの原文','校正：後続の原文']);
  assert.deepEqual(final.display.lines,[]);
  assert.deepEqual(final.waiting,[]);
  const replay = await fetch(app.url+'/ai/api/rooms/'+complete.room.id+'/clips/1?version=1',
    {headers:authorization(complete.token)});
  assert.equal(replay.status,200);
  assert.deepEqual(Buffer.from(await replay.arrayBuffer()),firstAudio);

  const calls = await app.geminiCalls();
  assert.deepEqual(inputs.map(({text,clip})=>calls.filter(entry=>entry.text===text && entry.digest===sha256(clip)).length),
    [2,2,1]);
  assert.equal(calls.length,5);
});

test('すべての枠が二度時間切れでも、待機中の箱は空き枠から新たに校正できる', {timeout:10000}, async t => {
  const app = await startServer(t,{
    GEMINI_REVIEW_TIMEOUT_MS:'500',
  });
  const complete = await app.room('枠待ちの完全AI案件',{mode:'complete-ai'});
  assert.equal(complete.status,201);
  const [desk, editor] = await Promise.all([app.connect(complete),app.connect(complete)]);
  await joinGeminiDesk(desk);
  assert.equal((await call(editor,'joinReviewer',reviewer)).ok,true);

  const audio = wave(290);
  const submit = (id,text) => call(desk,'publishBox',{key:'queue/'+id,version:1,text,clip:audio,forReview:true});
  const stalledTexts = [1,2,3].map(id=>'二度停止する原文'+id);
  const active = [1,2,3].map(id=>waitForBox(editor,card=>card.id===id && card.aiStatus==='processing'));
  const queued = waitForBox(editor,card=>card.id===4 && card.aiStatus==='queued');
  const released = waitForBox(editor,card=>card.id===4 && card.delivered);
  for (const [index,text] of stalledTexts.entries()) assert.equal((await submit(index+1,text)).ok,true);
  await Promise.all(active);
  assert.equal((await submit(4,'空き枠を待った箱')).ok,true);
  assert.equal((await queued).text,'');
  assert.deepEqual((await app.geminiCalls()).map(item=>item.text),stalledTexts);
  assert.equal((await released).text,'校正：空き枠を待った箱');
  const snapshot = await call(editor,'joinReviewer',reviewer);
  assert.deepEqual(snapshot.aiBoxes.map(box=>box.aiStatus),['audio-only','audio-only','audio-only','ready']);
  assert.ok(snapshot.aiBoxes.every(box=>box.delivered && box.audio));
  assert.deepEqual(snapshot.raw,[]);
  assert.equal(snapshot.aiAcquiredId,0);
  const calls = (await app.geminiCalls()).map(item=>item.text);
  assert.equal(calls.length,7);
  assert.ok(stalledTexts.every(text=>calls.filter(callText=>callText===text).length===2));
});

test('デスクと校閲が事前登録したIME辞書を同じ部屋の箱が参照する', {timeout:12000}, async t => {
  const app = await startServer(t);
  const complete = await app.room('辞書のある完全AI案件',{mode:'complete-ai'});
  const [desk, editor, observer] = await Promise.all([app.connect(complete),app.connect(complete),app.connect(complete)]);
  assert.equal((await call(desk,'deskState',{})).ok,true);
  await joinGeminiDesk(desk);
  assert.equal((await call(editor,'joinReviewer',reviewer)).ok,true);
  assert.deepEqual(await call(editor,'getGeminiDictionary',{}),{ok:true,dictionary:null});

  const original = Buffer.from('\ufeff!Microsoft IME Dictionary Tool\r\nよみ\t語句\t品詞\tコメント\r\nらいとくん\t光くん\t人名\t辞書側のメモ\r\nふりがな\tフリガナ\t名詞\t\r\n','utf16le');
  const registration = {name:'出演者.txt',file:original};
  assert.equal((await call(observer,'registerGeminiDictionary',registration)).ok,false);
  assert.equal((await call(desk,'registerGeminiDictionary',{name:'不正.txt',file:Buffer.from('よみのみ')})).ok,false);
  const notification = once(editor,'geminiDictionary',{signal:AbortSignal.timeout(2000)});
  const first = await call(desk,'registerGeminiDictionary',registration);
  assert.equal(first.ok,true);
  assert.equal(first.dictionary.count,2);
  assert.equal(first.dictionary.name,'出演者.txt');
  assert.deepEqual((await notification)[0],first.dictionary);
  assert.equal(await app.readDictionaries(),'らいとくん\t光くん\nふりがな\tフリガナ\n');
  assert.equal((await call(observer,'getGeminiDictionary',{})).ok,false);

  const publish = (id,text) => call(desk,'publishBox',{key:'辞書/'+id,version:1,text,clip:wave(25),forReview:true});
  const ready = waitForBox(editor,card=>card.id===2 && card.delivered);
  assert.equal((await publish(1,'ライト君。')).ok,true);
  assert.equal((await publish(2,'それ以外の一般語。')).ok,true);
  await ready;
  assert.equal((await app.readDictionaries()).split('光くん').length,2);
  assert.deepEqual((await app.geminiCalls()).map(x=>x.dictionaryUri),['https://mock.invalid/files/1','https://mock.invalid/files/1']);

  const invalidReplacement = {name:'失敗.txt',file:Buffer.from('しっぱい\tアップロード失敗\t名詞')};
  assert.equal((await call(editor,'registerGeminiDictionary',invalidReplacement)).ok,false);
  assert.deepEqual((await call(desk,'getGeminiDictionary',{})).dictionary,first.dictionary);
  const replacement = {name:'改訂.txt',file:Buffer.from('ひかるくん\t光くん\t人名\t備考')};
  const deskUpdate = once(desk,'geminiDictionary',{signal:AbortSignal.timeout(2000)});
  assert.equal((await call(editor,'registerGeminiDictionary',replacement)).ok,true);
  assert.equal((await deskUpdate)[0].name,'改訂.txt');
  const third = waitForBox(editor,card=>card.id===3 && card.delivered);
  assert.equal((await publish(3,'光る君。')).ok,true);
  await third;
  assert.equal((await app.geminiCalls()).at(-1).dictionaryUri,'https://mock.invalid/files/2');

  const independent = await app.room('別の完全AI案件',{mode:'complete-ai'});
  const otherDesk = await app.connect(independent);
  await call(otherDesk,'joinDesk',{});
  assert.deepEqual(await call(otherDesk,'getGeminiDictionary',{}),{ok:true,dictionary:null});
});

test('キーはデスクの接続とルームごとに分かれ、受付済みの箱は送信時の辞書とキーで再試行する', {timeout:12000}, async t => {
  const app = await startServer(t,{GEMINI_REVIEW_TIMEOUT_MS:'550'});
  const one = await app.room('キー交代の完全AI案件',{mode:'complete-ai'});
  const two = await app.room('別キーの完全AI案件',{mode:'complete-ai'});
  assert.equal(one.status,201);
  assert.equal(two.status,201);
  const [deskOne, editorOne, deskTwo, editorTwo] = await Promise.all([
    app.connect(one),app.connect(one),app.connect(two),app.connect(two),
  ]);
  const notices = [];
  editorOne.onAny((event,...args)=>notices.push([event,...args]));
  editorTwo.onAny((event,...args)=>notices.push([event,...args]));
  assert.equal((await call(editorOne,'joinReviewer',reviewer)).ok,true);
  assert.equal((await call(editorTwo,'joinReviewer',reviewer)).ok,true);
  assert.equal((await call(deskOne,'setGeminiKey',{key:deskKey})).ok,false);
  await joinGeminiDesk(deskOne);
  await joinGeminiDesk(deskTwo,secondRoomKey);

  const oldDict = await call(deskOne,'registerGeminiDictionary',{
    name:'以前の辞書.txt',file:Buffer.from('まえ\t旧辞書'),
  });
  assert.equal(oldDict.ok,true);
  assert.deepEqual(await call(deskTwo,'getGeminiDictionary',{}),{ok:true,dictionary:null});
  const otherDict = await call(deskTwo,'registerGeminiDictionary',{
    name:'別案件.txt',file:Buffer.from('べつ\t別案件の辞書'),
  });
  assert.equal(otherDict.ok,true);

  const audio = wave(700);
  function publish(socket,id,text) {
    return call(socket,'publishBox',{key:'keys/'+id,version:1,text,clip:audio,forReview:true});
  }
  const oldText = '再試行で復旧する原文';
  const processing = waitForBox(editorOne,card=>card.id===1 && card.aiStatus==='processing');
  const readyOne = waitForBox(editorOne,card=>card.id===2 && card.delivered);
  const readyTwo = waitForBox(editorTwo,card=>card.id===1 && card.delivered);
  assert.equal((await publish(deskOne,1,oldText)).ok,true);
  await processing;
  assert.equal((await publish(deskTwo,1,'別ルームの録音')).ok,true);
  deskOne.disconnect();
  const successor = await app.connect(one);
  assert.equal((await call(successor,'joinDesk',{})).ok,true);
  const withoutKey = await publish(successor,2,'交代後の録音');
  assert.equal(withoutKey.ok,false);
  assert.equal(withoutKey.retryable,false);

  const invalidKey = 'AIza'+'z'.repeat(35);
  const rejected = await call(successor,'setGeminiKey',{key:invalidKey});
  assert.equal(rejected.ok,false);
  assert.ok(!JSON.stringify(rejected).includes(invalidKey));
  assert.deepEqual((await call(editorOne,'getGeminiDictionary',{})).dictionary,oldDict.dictionary);

  const reused = await call(successor,'setGeminiKey',{key:deskKey});
  assert.equal(reused.ok,true);
  assert.deepEqual((await call(successor,'getGeminiDictionary',{})).dictionary,oldDict.dictionary);
  const dictionaryCleared = once(editorOne,'geminiDictionary',{signal:AbortSignal.timeout(2000)});
  const changed = await call(successor,'setGeminiKey',{key:successorKey});
  assert.equal(changed.ok,true);
  assert.deepEqual((await dictionaryCleared)[0],null);
  assert.deepEqual(await call(editorOne,'getGeminiDictionary',{}),{ok:true,dictionary:null});
  assert.deepEqual((await call(editorTwo,'getGeminiDictionary',{})).dictionary,otherDict.dictionary);
  const newDict = await call(successor,'registerGeminiDictionary',{
    name:'交代後.txt',file:Buffer.from('こうたい\t交代の辞書'),
  });
  assert.equal(newDict.ok,true);
  assert.equal((await publish(successor,2,'交代後の録音')).ok,true);
  await Promise.all([readyOne,readyTwo]);
  await app.waitForStaleResult(oldText);

  const calls = await app.geminiCalls();
  const oldCall = {text:oldText,digest:sha256(audio),keyDigest:sha256(deskKey),dictionaryUri:'https://mock.invalid/files/1'};
  const otherCall = {text:'別ルームの録音',digest:sha256(audio),keyDigest:sha256(secondRoomKey),dictionaryUri:'https://mock.invalid/files/2'};
  const newCall = {text:'交代後の録音',digest:sha256(audio),keyDigest:sha256(successorKey),dictionaryUri:'https://mock.invalid/files/3'};
  assert.deepEqual(calls.filter(entry=>entry.text===oldText),[oldCall,oldCall]);
  assert.deepEqual(calls.filter(entry=>entry.text!==oldText),[otherCall,newCall]);

  const roomList = await fetch(app.url+'/ai/api/rooms').then(response=>response.json());
  const metadata = JSON.stringify([roomList,await call(successor,'deskState',{}),await call(editorOne,'joinReviewer',reviewer),
    await call(editorTwo,'joinReviewer',reviewer),reused,changed,oldDict,otherDict,newDict,notices]);
  const saved = await app.readRoomStore();
  for (const secret of [deskKey,secondRoomKey,successorKey]) {
    assert.ok(!metadata.includes(secret) && !metadata.includes(sha256(secret)));
    assert.ok(!saved.includes(secret) && !saved.includes(sha256(secret)));
  }
});

test('デスクの席は所有中の接続が明示的に返せば切断前でも引き継げる', {timeout:8000}, async t => {
  const app = await startServer(t);
  const complete = await app.room('画面切り替えの完全AI案件',{mode:'complete-ai'});
  assert.equal(complete.status,201);
  const [previous, successor] = await Promise.all([app.connect(complete),app.connect(complete)]);
  await joinGeminiDesk(previous);

  // Releasing from a waiting socket cannot free a different connection's seat.
  await call(successor,'leaveDesk',{});
  assert.equal((await call(successor,'joinDesk',{})).ok,false);
  assert.equal((await call(previous,'leaveDesk',{})).ok,true);
  assert.equal(previous.connected,true);
  assert.equal((await call(successor,'joinDesk',{})).ok,true);

  // A repeated release from the previous desk must not disturb the new owner.
  await call(previous,'leaveDesk',{});
  assert.equal((await call(previous,'joinDesk',{})).ok,false);
  assert.equal((await call(previous,'setGeminiKey',{key:deskKey})).ok,false);
  const box = {key:'leave-desk/1',version:1,text:'切り替え後の原稿',clip:wave(420),forReview:true};
  const withoutKey = await call(successor,'publishBox',box);
  assert.equal(withoutKey.ok,false);
  assert.equal(withoutKey.retryable,false);
  assert.equal((await call(successor,'setGeminiKey',{key:successorKey})).ok,true);
  assert.equal((await call(successor,'publishBox',box)).ok,true);
});

test('比較ログは校閲だけが取得し、認識・入力原稿・校正文・改ページ前の送出を区別する', async t => {
  const app = await startServer(t,{GEMINI_REVIEW_TIMEOUT_MS:'150'});
  const room = await app.room('比較',{mode:'complete-ai'});
  const standard = await app.room('通常');
  const [desk,editor,other,standardReviewer] = await Promise.all([app.connect(room),app.connect(room),app.connect(room),app.connect(standard)]);
  const event = {id:'asr/1',text:'認識原文',engine:'vosk',at:900};
  const source = {text:'認識原',engine:'vosk',partial:true,approximate:true};
  const admission = await call(editor,'joinReviewer',reviewer);
  assert.equal(admission.comparisonLogAvailable,true);
  assert.equal((await call(standardReviewer,'joinReviewer',reviewer)).comparisonLogAvailable,false);
  for (const client of [desk,other,standardReviewer]) assert.equal((await call(client,'getComparisonLog',{})).ok,false);
  assert.equal((await call(other,'deskState',{})).ok,true);
  assert.equal((await call(other,'comparisonRecognition',event)).ok,false);
  await joinGeminiDesk(desk);
  assert.equal((await call(desk,'getComparisonLog',{})).ok,false);
  assert.equal((await call(desk,'comparisonRecognition',event)).ok,true);
  assert.equal((await call(desk,'comparisonRecognition',{...event,text:'再送'})).ok,true);
  const ready = waitForBox(editor,box=>box.id===2 && box.delivered);
  const publish = (key,text,recognition) => call(desk,'publishBox',
    {key,text,recognition,version:1,forReview:true,clip:wave(120)});
  assert.equal((await publish('1','デスク編集',source)).ok,true);
  assert.equal((await publish('2','処理できない原文')).ok,true);
  await ready;
  const item = once(editor,'reviewItem');
  const take = id=>call(editor,'takeAiReviewBox',{id,session:admission.session});
  assert.equal((await take(1)).ok,true);
  const [{id:inputId}] = await item;
  const final = '人の校閲で句読点まで直した字幕です。'.repeat(3);
  const payload = {session:admission.session,revision:admission.reviewDraft.revision,inputId,
    comparisonAcquiredId:1,text:final};
  const unsubmitted = await call(editor,'getComparisonLog',{draft:payload});
  assert.equal(unsubmitted.log.pendingText,final);
  assert.equal(unsubmitted.log.groups[0].complete,false);
  assert.equal((await take(2)).ok,true);
  const action = {id:'send-comparison',kind:'send-all',draft:payload};
  const send = await call(editor,'captionAction',action);
  assert.equal(send.ok,true);
  assert.deepEqual(await call(editor,'captionAction',action),send);
  assert.equal((await call(editor,'getComparisonLog',{draft:payload})).ok,false);
  const {log} = await call(editor,'getComparisonLog',{});
  assert.deepEqual(log.recognition,[event]);
  assert.deepEqual(log.boxes,[
    {id:1,original:'デスク編集',corrected:'校正：デスク編集',recognition:source,state:'ready'},
    {id:2,original:'処理できない原文',corrected:null,recognition:null,state:'audio-only'},
  ]);
  assert.equal(log.pendingText,'');
  assert.deepEqual(log.groups.map(g=>[g.boxIds,g.complete]),[[[1],true],[[2],false]]);
  assert.equal(log.groups[0].sends.length,1);
  assert.equal(log.groups[0].sends[0].text,final);
  assert.equal(log.groups[0].sends[0].id,action.id);
  assert.equal(log.groups[0].sends[0].automatic,false);
  assert.equal(typeof log.groups[0].sends[0].at,'number');
});

test('収録原音の範囲を順に保ち、GeminiとF2のWAVを同一にし、空の原稿・無音・録音なしも取得できる', {timeout:12000}, async t => {
  const app = await startServer(t,{GEMINI_REVIEW_TIMEOUT_MS:'160'});
  const room = await app.room('連続した原音',{mode:'complete-ai'});
  const [desk, editor] = await Promise.all([app.connect(room),app.connect(room)]);
  await joinGeminiDesk(desk);
  const admission = await call(editor,'joinReviewer',reviewer);
  const session = 'c39ac70b-fbd1-46b2-addb-6b7741633f69';
  const pcm = Buffer.alloc(2*24000);
  for(let i=0;i<24000;i++){
    if(i<400 || i>=22800)pcm.writeInt16LE(i%1024-500,2*i);
  }
  const uploaded = await call(desk,'deskPcm',{session,start:0,pcm});
  assert.equal(uploaded.ok,true,JSON.stringify(uploaded));
  const specs = [
    {start:0,end:400,playStart:0,text:'再試行で復旧する原文'},
    {start:400,end:16400,playStart:400,text:'',silenceOnly:true},
    {start:16400,end:24000,playStart:22800,text:''},
    {start:24000,end:24000,playStart:24000,text:'追加原稿'},
  ];
  const inOrder = waitForBox(editor,box=>box.id===4 && box.delivered);
  for(const [index,{text,...range}] of specs.entries()){
    const result=await call(desk,'publishBox',{key:'range/'+index,version:1,forReview:true,text,
      audioRange:{session,silenceOnly:false,...range}});
    assert.equal(result.ok,true,JSON.stringify(result));
  }
  await inOrder;
  const calls=await app.geminiCalls();
  assert.deepEqual(calls.map(c=>c.text).sort(),['','再試行で復旧する原文','再試行で復旧する原文'].sort());
  const url=id=>app.url+'/ai/api/rooms/'+room.room.id+'/clips/'+id+'?version=1';
  const opts={headers:authorization(room.token)};
  const data=async(id,raw)=>{
    const r=await fetch(url(id)+(raw?'&raw=1':''),opts);assert.equal(r.status,200);
    return Buffer.from(await r.arrayBuffer());
  };
  const originals=await Promise.all([1,2,3].map(id=>data(id,true)));
  assert.deepEqual(Buffer.concat(originals.map(w=>w.subarray(44))),pcm);
  const normal=await data(3,false);
  assert.deepEqual(normal.subarray(44),pcm.subarray(22800*2));
  assert.equal(sha256(normal),calls.find(c=>c.text==='').digest);
  assert.equal(sha256(await data(1,false)),calls.find(c=>c.text==='再試行で復旧する原文').digest);
  assert.equal((await fetch(url(2),opts)).status,404);
  assert.equal((await fetch(url(3)+'&raw=1')).status,403);
  assert.equal((await fetch(url(4)+'&raw=1',opts)).status,404);
  const partial=await fetch(url(3)+'&raw=1',{headers:{...opts.headers,Range:'bytes=40-275'}});
  assert.equal(partial.status,206);
  assert.equal(partial.headers.get('content-range'),'bytes 40-275/'+originals[2].length);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()),originals[2].subarray(40,276));
  assert.equal((await fetch(url(3),{headers:{...opts.headers,Range:'bytes=9000000-'}})).status,416);
  const take=id=>call(editor,'takeAiReviewBox',{id,session:admission.session});
  assert.equal((await take(2)).ok,false);
  assert.equal((await take(1)).box.rawAudio,true);
  const silent=(await take(2)).box;
  assert.equal(silent.skipReason,'silence');assert.equal(silent.audio,false);assert.equal(silent.rawAudio,true);
  assert.equal((await take(3)).box.text,'校正：');
  const typeOnly=(await take(4)).box;
  assert.equal(typeOnly.skipReason,'no-audio');assert.equal(typeOnly.text,'追加原稿');assert.equal(typeOnly.audio,false);
  const snapshot=await call(editor,'getComparisonLog',{});
  assert.equal(snapshot.log.boxes[3].corrected,null);
  assert.equal(snapshot.log.boxes[3].state,'no-audio');
});

test('8 MiBを超える発言もひとつの箱で原音・通常再生と原稿を取得できる', {timeout:16000}, async t => {
  const app=await startServer(t);
  const room=await app.room('長い発言',{mode:'complete-ai'});
  const [desk,editor]=await Promise.all([app.connect(room),app.connect(room)]);
  await joinGeminiDesk(desk);
  const admission=await call(editor,'joinReviewer',reviewer);
  const session='0ba77147-0b31-4f31-84db-cfca01f0aafe';
  const packet=Buffer.alloc(64*1024,37);
  const size=8*1024*1024;
  for (let start=0;start<size;start+=packet.length) {
    const result=await call(desk,'deskPcm',{session,start:start/2,pcm:packet});
    assert.equal(result.ok,true,JSON.stringify(result));
  }
  const original='長い発言の原稿';
  const payload={key:'large/1',version:1,forReview:true,text:original,
    audioRange:{session,start:0,end:size/2,playStart:0,silenceOnly:false}};
  const published=await call(desk,'publishBox',payload);
  assert.equal(published.ok,true,JSON.stringify(published));
  const take=await call(editor,'takeAiReviewBox',{id:1,session:admission.session});
  assert.equal(take.ok,true);
  assert.equal(take.box.text,original);
  assert.deepEqual([take.box.audio,take.box.rawAudio,take.box.skipReason],[true,true,'too-long']);
  for(const raw of ['', '&raw=1']) {
    const response=await fetch(app.url+'/ai/api/rooms/'+room.room.id+'/clips/1?version=1'+raw,{
      headers:{...authorization(room.token),Range:'bytes=-128'}});
    assert.equal(response.status,206);
    assert.equal(response.headers.get('content-range'),'bytes '+(size+44-128)+'-'+(size+43)+'/'+(size+44));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),packet.subarray(0,128));
  }
  assert.deepEqual(await app.geminiCalls(),[]);
});

test('校閲の通常再生だけ完全無音を転送前に短縮し、F2・保存原音・Gemini入力を維持する',async t=>{
  const app=await startServer(t);
  const room=await app.room('通常再生の転送',{mode:'complete-ai'});
  const [desk,editor]=await Promise.all([app.connect(room),app.connect(room)]);
  await joinGeminiDesk(desk);
  await call(editor,'joinReviewer',reviewer);
  const session='compact-test';
  const pcm=Buffer.alloc(2*(192000+16000+2));
  pcm.writeInt16LE(1,0);
  pcm.writeInt16LE(-1,2*192001);
  pcm.fill(27,2*192002);
  // Repeat an acknowledged prefix, then overlap it with the next upload.
  for(const [start,stop] of [[0,24000],[0,24000],[23500,192000],[192000,pcm.length/2]]) {
    const result=await call(desk,'deskPcm',{session,start,pcm:pcm.subarray(2*start,2*stop)});
    assert.equal(result.end,stop);
  }
  const delivered=waitForBox(editor,box=>box.id===1 && box.delivered);
  const published=await call(desk,'publishBox',{key:'clip1',version:1,forReview:true,text:'一番',
    audioRange:{session,start:0,end:pcm.length/2,playStart:0,silenceOnly:false}});
  assert.equal(published.ok,true);
  await delivered;
  const path=app.url+'/ai/api/rooms/'+room.room.id+'/clips/';
  const headers=authorization(room.token);
  const fetchWav=async (id,view='',range)=>{
    const response=await fetch(path+id+'?version=1'+view,
      {headers:range?{...headers,Range:range}:headers});
    assert.equal(response.status,range?206:200);
    return {bytes:Buffer.from(await response.arrayBuffer()),range:response.headers.get('content-range')};
  };
  const original=(await fetchWav(1)).bytes;
  assert.deepEqual(original.subarray(44),pcm);
  const expected=Buffer.concat([original.subarray(0,44+2*3201),pcm.subarray(2*192001)]);
  expected.writeUInt32LE(expected.length-8,4);
  expected.writeUInt32LE(expected.length-44,40);
  const normal=await fetchWav(1,'&compact=1','bytes=0-65579');
  assert.deepEqual(normal.bytes,expected);
  assert.equal(normal.range,'bytes 0-'+(expected.length-1)+'/'+expected.length);
  // Includes both sides of the splice, beginning and ending on odd byte boundaries.
  const partial=await fetchWav(1,'&compact=1','bytes=6443-6452');
  assert.deepEqual(partial.bytes,expected.subarray(6443,6453));
  for(const extra of ['&context=1&compact=1','&raw=1&compact=1','']){
    assert.deepEqual((await fetchWav(1,extra)).bytes,original);
  }
  assert.equal((await fetch(path+'1?version=1&compact=1')).status,403);
  const legacy=waitForBox(editor,box=>box.id===2 && box.delivered);
  assert.equal((await call(desk,'publishBox',{key:'clip2',version:1,text:'二番',forReview:true,clip:original})).ok,true);
  await legacy;
  assert.deepEqual((await fetchWav(2,'&compact=1')).bytes,expected);
  assert.deepEqual((await fetchWav(2)).bytes,original);
  assert.deepEqual((await app.geminiCalls()).map(c=>c.digest),[sha256(original),sha256(original)]);
});
