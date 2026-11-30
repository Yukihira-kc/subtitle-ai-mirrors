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
function desk(mode='complete-ai', capability=true) {
  const fields=new Map(), boxes=[], captures=[];
  const get=id=>{
    if(!fields.has(id))fields.set(id,new Field());
    return fields.get(id);
  };
  const doc=new EventTarget();
  doc.getElementById=get;
  const deskSocket={};
  const sandbox=vm.createContext({
    document:doc, location:{hash:''}, Blob, boxes, role:'デスク', deskMode:mode, recordingKey:'desk-page',
    deskAudioContinuity:capability, deskOnline:true, deskSocket, comparisonLogAvailable:false, console, roomReady:Promise.resolve(),
    setTimeout, clearTimeout,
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
    editor.setSelectionRange(start,end);editor.onbeforeinput();editor.setRangeText(text,start,end);editor.oninput();
  }
  return {page,editor,boxes,captures,send,edit,get};
}
function ranges(app) {
  return app.boxes.map(box=>[box.text,box.audioRange.start,box.audioRange.end]);
}
function chooseAudioVersion(app,version) {
  const selector=app.get('audio-version');
  selector.value=version;selector.onchange();
}

test('確定待ちでは未確定文を送らず、2つの確定結果をまたいで語尾の時刻で切れる',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(3*rate));
  assert.equal(app.get('audio-version').value,'confirmed');
  assert.equal(app.get('unconfirmed-region').hidden,false);
  app.page.result('今日から3月30日',.1,1.2,false);
  assert.equal(app.get('unconfirmed-text').textContent,'今日から3月30日');
  assert.equal(app.editor.value,'');
  app.send();
  assert.equal(app.boxes.length,0);
  const first='今日から3月31日です。';
  app.page.result(first,.1,1.2,true);
  app.page.result('明日は4月1',1.4,2.2,false);
  assert.equal(app.editor.value,first+'\n');
  const second='明日は4月1日です。';
  app.page.result(second,1.4,2.8,true,[['明日',1.4,1.7],['は',1.7,1.8],['4月1日',1.8,2.5],['です',2.5,2.8]]);
  assert.equal(app.get('unconfirmed-region').hidden,false);
  assert.equal(app.get('unconfirmed-text').textContent,'');
  const split=first.length+'明日は'.length;
  app.edit(first.length,first.length+1,'');
  app.edit(split,split,'\n');
  assert.match(app.get('cut-timing').textContent,/語の時刻あり/);
  app.send();app.send();
  assert.deepEqual(ranges(app),[[first+'明日は',0,28800],['4月1日です。',28800,44800]]);
  assert.deepEqual(app.boxes.map(b=>b.approx),[false,false]);
});

test('確定待ちの時刻表示は語の内部、文字の置換、手入力を区別する',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('開会します。',.2,1.4,true,[['開会',.2,.8],['します',.8,1.4]]);
  app.edit(1,1,'\n');
  assert.match(app.get('cut-timing').textContent,/時刻は推定/);
  app.edit(1,2,'');
  assert.match(app.get('cut-timing').textContent,/語の時刻あり/);
  app.edit(4,5,'すよ');
  assert.match(app.get('cut-timing').textContent,/時刻は推定/);
  app.send();
  app.edit(0,0,'手入力');
  assert.match(app.get('cut-timing').textContent,/対応する音声なし/);
  app.send();
  assert.deepEqual(ranges(app),[['開会しますよ。',0,22400],['手入力',22400,22400]]);
});

test('確定した語尾まで録音が届くと時刻表示も更新する',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(rate/2));
  app.page.result('開会',.1,.9,true,[['開会',.1,.9]]);
  assert.match(app.get('cut-timing').textContent,/時刻は推定/);
  app.page.add(new Int16Array(rate/2));
  assert.match(app.get('cut-timing').textContent,/語の時刻あり/);
  app.send();
  assert.deepEqual(ranges(app),[['開会',0,14400]]);
});

test('Azure 完全AIは時刻の再計算・別発話をまたいでも原音先頭から録音末尾まで割り当てる',async()=>{
  const app=desk();
  chooseAudioVersion(app,'continuous');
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
  chooseAudioVersion(app,'continuous');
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
  assert.equal(select.value,'confirmed');assert.equal(select.disabled,false);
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
