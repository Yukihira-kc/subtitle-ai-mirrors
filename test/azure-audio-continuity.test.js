'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rate = 16000;
const html = fs.readFileSync(path.join(__dirname,'..','public','azure.html'),'utf8');

class Field extends EventTarget {
  value = '';
  selectionStart = 0;
  selectionEnd = 0;
  setRangeText(text,start,end) {
    this.value = this.value.slice(0,start)+text+this.value.slice(end);
  }
  setSelectionRange(start,end) { this.selectionStart=start; this.selectionEnd=end; }
  focus() {}
  click() { this.onclick(); }
}
function desk(mode='complete-ai', capability=true, savedVersion) {
  const fields=new Map(), boxes=[], captures=[];
  const get=id=>{
    if(!fields.has(id))fields.set(id,new Field());
    return fields.get(id);
  };
  const doc=new EventTarget();
  doc.getElementById=get;
  const deskSocket={};
  const storage=new Map();
  if(savedVersion)storage.set('test/azure-box-audio-version',savedVersion);
  const sandbox=vm.createContext({
    document:doc, location:{hash:''}, Blob, boxes, role:'デスク', deskMode:mode, recordingKey:'desk-page',
    deskAudioContinuity:capability, deskOnline:true, deskSocket, comparisonLogAvailable:false, console, roomReady:Promise.resolve(),
    setTimeout, clearTimeout,
    SubtitleConnection:{storageKey:key=>'test/'+key},
    sessionStorage:{
      getItem:key=>storage.get(key)??null,
      setItem:(key,value)=>storage.set(key,value),
      removeItem:key=>storage.delete(key),
    },
    draw(){}, watchDesk(){}, addEventListener(){}, setDeskRecognitionBusy(){},
    publishBox(box){ box.forReview=mode==='complete-ai'; return !!(box.audioRange||box.audio); },
    deskAudioUpload:{append(session,start,pcm){ captures.push({session,start,pcm}); }},
    DeskLeadingSilence: class {
      length=0;
      append(block) { this.length+=block.length; }
      range(start,end) {
        assert.ok(start>=0 && start<=end && end<=this.length);
        return {playStart:start,silenceOnly:false};
      }
    },
  });
  sandbox.window=sandbox;
  for(const [,body] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)){
    if(body.trim())vm.runInContext(body,sandbox);
  }
  const page=vm.runInContext(`({
    begin(){ currentRun={start:total,engine:'F0'};startCaptureRun(currentRun); },
    add(block){captureBlock(currentRun,block);},
    result(text,start,end,final,words=[]){
      const Words=words.map(([Word,begin,finish])=>({
        Word,Offset:Math.round(begin*1e7),Duration:Math.round((finish-begin)*1e7)
      }));
      receive({text,offset:Math.round(start*1e7),duration:Math.round((end-start)*1e7),json:JSON.stringify({NBest:[{Words}]})},
        final,currentRun.start/rate,'F0');
    }, stop, stopWithLateFinal(text){
      const base=currentRun.start/rate;
      recognizer={stopContinuousRecognitionAsync(ok){
        Promise.resolve().then(()=>{receive({text,offset:0,duration:5000000,json:'{}'},true,base);ok()});
      },close(){}};
      return stop();
    }
  })`,sandbox);
  const editor=get('pool');
  function send() {
    const event=new Event('keydown',{cancelable:true});
    Object.defineProperty(event,'key',{value:'F12'});
    doc.dispatchEvent(event);assert.ok(event.defaultPrevented);
  }
  function edit(start,end,text){
    editor.setSelectionRange(start,end);editor.onbeforeinput();
    editor.setRangeText(text,start,end);editor.setSelectionRange(start+text.length,start+text.length);
    editor.oninput();
  }
  return {page,editor,boxes,captures,send,edit,get};
}
function ranges(app) {
  return app.boxes.map(box=>[box.text,box.audioRange.start,box.audioRange.end]);
}

test('途中結果をその場で直して改行・F12でき、後から届いた確定結果は未送信の続きを更新する',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(3*rate));
  assert.equal(app.get('audio-version').value,'continuous');
  app.page.result('本日は開会を宣言',.1,1.2,false);
  assert.equal(app.editor.value,'本日は開会を宣言');
  app.edit(0,2,'本会議');
  app.edit(4,4,'\n');
  app.page.result('本日は開会を宣言します',.1,1.8,false);
  assert.equal(app.editor.value,'本会議は\n開会を宣言します');
  app.send();
  assert.deepEqual(app.boxes.map(box=>box.text),['本会議は']);
  const sentEnd=app.boxes[0].audioRange.end;
  assert.ok(sentEnd>0 && sentEnd<.9*rate);
  assert.equal(app.editor.value,'開会を宣言します');
  app.page.result('本日は開会を宣言いたします。',.1,2.1,true);
  assert.equal(app.editor.value,'開会を宣言いたします。\n');
  assert.equal(app.boxes[0].audioRange.end,sentEnd);
  app.page.result('続いて議事',2.1,2.5,false);
  assert.equal(app.editor.value,'開会を宣言いたします。\n続いて議事');
  app.send();
  assert.deepEqual(ranges(app).slice(1),[['開会を宣言いたします。',sentEnd,33600]]);
  assert.equal(app.editor.value,'続いて議事');
  app.page.result('続いて議事に入ります。',2.1,3,true);app.send();
  assert.deepEqual(ranges(app).at(-1),['続いて議事に入ります。',33600,48000]);
  assert.equal(app.editor.value,'');
});

test('確定後もデスクが語の途中で改行し、決めた箱を一つずつ取得順に送れる',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('開会します。',.2,1.4,true,[['開会',.2,.8],['します',.8,1.4]]);
  app.edit(1,1,'\n');
  app.send();app.send();
  assert.deepEqual(ranges(app),[['開',0,8000],['会します。',8000,22400]]);
  app.edit(0,0,'手入力');app.send();
  assert.deepEqual(ranges(app).at(-1),['手入力',22400,22400]);
});

test('確定語の後の句点でF12を押しても語の終了時刻を維持し、残りの原音は次の箱に入る',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('晴れ',.4,1,false);
  app.page.result('晴れ。',.4,1.35,true,[['晴れ',.4,1.1]]);
  app.send();
  assert.deepEqual(ranges(app),[['晴れ。',0,17600]]);
  app.page.result('次。',1.42,2,true,[['次',1.42,2]]);
  app.send();
  assert.deepEqual(ranges(app),[['晴れ。',0,17600],['次。',17600,32000]]);
});

test('最終語をデスクが書き換えた箱には元の語末の時刻を強制しない',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('晴れ',.4,1,false);
  app.page.result('晴れ。',.4,1.35,true,[['晴れ',.4,1.1]]);
  app.edit(1,2,'天');
  app.send();
  assert.deepEqual(ranges(app),[['晴天。',0,21600]]);
});

test('F12で途中原稿を全文送信しても、確定時に句点だけが新しい箱に残らない',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('開会します',0,.8,false);app.send();
  app.page.result('開会します。',0,1,true);
  assert.equal(app.editor.value,'');
  app.send();assert.equal(app.boxes.length,1);
  app.page.result('次の議案',1,1.4,false);
  assert.equal(app.editor.value,'次の議案');
  app.send();
  assert.deepEqual(ranges(app),[['開会します',0,12800],['次の議案',12800,22400]]);
});

const weatherWords=[['今日',0,.4],['は',.4,.6],['晴れ',.6,1.05],['です',1.05,1.5]];

test('「きょう」を確定前に送った後「今日は晴れです。」に変わっても、未送信の続きが消えない',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('きょう',0,.4,false);app.send();
  assert.deepEqual(ranges(app),[['きょう',0,6400]]);
  app.page.result('今日は晴れです。',0,1.5,true,weatherWords);
  assert.equal(app.editor.value,'は晴れです。\n');
  app.send();
  assert.deepEqual(ranges(app),[['きょう',0,6400],['は晴れです。',6400,24000]]);
});

test('送信済み「きょう」が複数回書き換わっても、最後の語時刻で残りを確定する',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('きょう',0,.45,false);app.send();
  const originalRange=['きょう',0,7200];
  assert.deepEqual(ranges(app),[originalRange]);
  app.page.result('今日は晴れ',0,1.02,false,[['今日は晴れ',0,1.02]]);
  assert.deepEqual(ranges(app),[originalRange]);
  app.page.result('今日は晴れです。',0,1.8,true,[['今日',0,.45],['は',.45,.63],['晴れ',.63,1.15],['です',1.15,1.8]]);
  assert.equal(app.editor.value,'は晴れです。\n');
  app.send();
  assert.deepEqual(ranges(app),[originalRange,['は晴れです。',7200,28800]]);
});

test('「きょう」をIMEで「今日」に変換中に届いた確定結果は、変換終了後に残りの原稿を補う',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('きょう',0,.4,false);
  app.editor.setSelectionRange(0,3);
  app.editor.dispatchEvent(new Event('compositionstart'));
  app.edit(0,3,'今日');
  app.page.result('今日は晴れです。',0,1.5,true,weatherWords);
  assert.equal(app.editor.value,'今日');
  assert.equal(app.boxes.length,0);
  app.editor.dispatchEvent(new Event('compositionend'));
  assert.equal(app.editor.value,'今日は晴れです。\n');
  app.send();
  assert.deepEqual(ranges(app),[['今日は晴れです。',0,24000]]);
});

test('語時刻がないケースでも「きょう」を送信した後の確定で未送信の続きを受け取る',()=>{
  for(const [final,remainder] of [['きょうははれです。','ははれです。'],['今日は晴れです。','は晴れです。']]){
    const app=desk();
    app.page.begin();app.page.add(new Int16Array(2*rate));
    app.page.result('きょう',0,.4,false);app.send();
    app.page.result(final,0,1.5,true);
    assert.equal(app.editor.value,remainder+'\n');
    app.send();
    assert.deepEqual(ranges(app),[['きょう',0,6400],[remainder,6400,24000]]);
  }
});

test('確定結果が空の発話では途中原稿を残し、続く発話を別の行で取り込む',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('聞こえました',0,.75,false);
  app.page.result('',0,.9,true);
  app.page.result('次の発言',1,1.7,false);
  assert.equal(app.editor.value,'聞こえました\n次の発言');
  app.send();app.send();
  assert.deepEqual(ranges(app),[['聞こえました',0,12000],['次の発言',12000,27200]]);
});

test('保存されていた確定待ち設定は即時編集できる新版で開き、明示した従来版は維持する',async()=>{
  const migrated=desk('complete-ai',true,'confirmed'), legacy=desk('complete-ai',true,'legacy');
  await Promise.resolve();
  assert.equal(migrated.get('audio-version').value,'continuous');
  assert.equal(legacy.get('audio-version').value,'legacy');
  migrated.page.begin();migrated.page.add(new Int16Array(rate));
  migrated.page.result('すぐに送信',0,.5,false);migrated.send();
  assert.deepEqual(ranges(migrated),[['すぐに送信',0,8000]]);
});

test('Azure 完全AIは時刻の再計算・別発話をまたいでも原音先頭から録音末尾まで割り当てる',async()=>{
  const app=desk();
  app.page.begin();
  const first=Int16Array.from({length:rate},(_,i)=>i);
  const second=Int16Array.from({length:rate},(_,i)=>32767-i);
  app.page.add(first);
  app.page.result('第一',.17,1.25,false);
  app.send();
  assert.deepEqual(ranges(app),[['第一',0,rate]]);
  app.page.add(second);
  app.page.result('第一',.1,1.43,true);
  app.page.result('第二',1.53,1.8,true);
  app.send();
  await app.page.stop();
  assert.deepEqual(ranges(app),[['第一',0,rate],['第二',rate,28800],['',28800,32000]]);
  assert.deepEqual(app.captures.map(c=>[c.session,c.start]),[['desk-page',0],['desk-page',rate]]);
  const pcm=Buffer.concat(app.captures.map(c=>Buffer.from(c.pcm.buffer)));
  const clips=app.boxes.map(b=>pcm.subarray(2*b.audioRange.start,2*b.audioRange.end));
  assert.ok(Buffer.concat(clips).equals(Buffer.concat([Buffer.from(first.buffer),Buffer.from(second.buffer)])));
});

test('時刻が前の箱より手前の場合も原稿は残り、前箱の音を再利用しない',async()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(rate));
  app.page.result('先の箱',0,.8,true);app.send();
  app.page.result('時刻が重なった箱',.1,.6,true);app.send();
  await app.page.stop();
  assert.deepEqual(ranges(app),[['先の箱',0,12800],['時刻が重なった箱',12800,12800],['',12800,16000]]);
});

test('停止・IME編集中は未送信の原稿を先に送ってから未割当の原音を補完する',async()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(rate));
  app.page.result('未送信の発言',.1,.7,false);
  app.editor.dispatchEvent(new Event('compositionstart'));
  await app.page.stop();
  assert.equal(app.boxes.length,0);
  app.editor.dispatchEvent(new Event('compositionend'));
  app.send();
  assert.deepEqual(ranges(app),[['未送信の発言',0,11200],['',11200,16000]]);
  await app.page.stop();
  assert.equal(app.boxes.length,2);
  app.page.begin();app.page.add(new Int16Array(37));await app.page.stop();
  assert.deepEqual(ranges(app).at(-1),['',16000,16037]);
});

test('認識文が一切ない録音の停止と、停止後に原稿を消した場合も音を箱にする',async()=>{
  const app=desk();app.page.begin();app.page.add(new Int16Array(63));await app.page.stop();
  assert.deepEqual(ranges(app),[['',0,63]]);
  app.page.begin();app.page.add(new Int16Array(rate));app.page.result('手入力で削除',0,.5,true);
  await app.page.stop();assert.equal(app.boxes.length,1);
  app.edit(0,app.editor.value.length,'');
  assert.deepEqual(ranges(app),[['',0,63],['',63,16063]]);
});

test('現行プロトコルと通常版は従来どおりAzure認識範囲のWAVを送る',async()=>{
  for(const [mode,cap] of [['complete-ai',false],['standard',true]]){
    const app=desk(mode,cap);app.page.begin();app.page.add(new Int16Array(rate));
    app.page.result('発言',.25,.5,true);app.send();await app.page.stop();
    assert.equal(app.boxes.length,1);assert.equal(app.captures.length,0);
    assert.equal(app.boxes[0].audioRange,undefined);assert.equal(app.boxes[0].audio.size,44+.25*rate*2);
  }
});

test('停止中にAzureから届いた確定文より前に末尾音声の箱を流さない',async()=>{
  const app=desk();app.page.begin();app.page.add(new Int16Array(rate));
  await app.page.stopWithLateFinal('最後の発言');
  assert.equal(app.boxes.length,0);
  assert.equal(app.editor.value,'最後の発言\n');
  app.send();
  assert.deepEqual(ranges(app),[['最後の発言',0,8000],['',8000,16000]]);
});

test('新版対応ルームでも録音前に従来版を選べ、開始後のクリックでは二つの処理を混ぜない',async()=>{
  const app=desk();
  await Promise.resolve();
  assert.equal(app.get('audio-version-row').hidden,false);
  const select=app.get('audio-version');
  assert.equal(select.value,'continuous');assert.equal(select.disabled,false);
  select.value='legacy';select.onchange();
  app.page.begin();app.page.add(new Int16Array(rate));
  assert.equal(select.disabled,true);
  select.value='continuous';select.onchange();assert.equal(select.value,'legacy');
  app.page.result('旧版',.25,.5,true);app.send();await app.page.stop();
  assert.equal(app.captures.length,0);
  assert.equal(app.boxes[0].audioRange,undefined);
  assert.equal(app.boxes[0].audio.size,44+.25*rate*2);
  assert.equal(select.disabled,true);
  for(const [mode,cap] of [['complete-ai',false],['standard',true]]){
    const legacy=desk(mode,cap);await Promise.resolve();
    assert.equal(legacy.get('audio-version-row').hidden,true);
  }
});
