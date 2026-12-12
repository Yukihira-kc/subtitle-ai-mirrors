'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rate = 16000;
const html = fs.readFileSync(path.join(__dirname,'..','public','azure.html'),'utf8');

class Field extends EventTarget {
  dataset = {};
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
function desk(mode='complete-ai', capability=true, savedVersion, comparisonLogAvailable=false) {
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
    deskAudioContinuity:capability, deskOnline:true, deskSocket, comparisonLogAvailable, console, roomReady:Promise.resolve(),
    setTimeout, clearTimeout,
    SubtitleConnection:{storageKey:key=>'test/'+key},
    sessionStorage:{
      getItem:key=>storage.get(key)??null,
      setItem:(key,value)=>storage.set(key,value),
      removeItem:key=>storage.delete(key),
    },
    draw(){}, watchDesk(){}, addEventListener(){}, setDeskRecognitionBusy(){},
    publishBox(box){ box.forReview=mode==='complete-ai'; return !!(box.audioRange||box.audio); },
    deskAudioUpload:{append(session,start,pcm,startsRun){ captures.push({session,start,pcm,startsRun}); }},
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
    result(text,start,end,final,words=[],displayWords=[]){
      const timed=entries=>entries.map(([Word,begin,finish])=>({
        Word,Offset:Math.round(begin*1e7),Duration:Math.round((finish-begin)*1e7)
      }));
      const detail={Words:timed(words),DisplayWords:timed(displayWords)};
      receive({text,offset:Math.round(start*1e7),duration:Math.round((end-start)*1e7),json:JSON.stringify({NBest:[detail]})},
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

test('Azure確定文の末尾の句点だけを選別し、原文と語時刻がない箱の末尾を保つ',()=>{
  for(const [raw,visible] of [
    ['本件につきましては。','本件につきましては'],
    ['資料に記載しておりますので。','資料に記載しておりますので'],
    ['以上で説明を終わります。','以上で説明を終わります。'],
    ['本日の議案は承認された。','本日の議案は承認された。'],
    ['1.5倍です。続いて、次の件ですが。','1.5倍です。続いて、次の件ですが'],
  ]){
    const app=desk('complete-ai',true,undefined,true);
    app.page.begin();app.page.add(new Int16Array(rate*2));
    app.page.result(raw,0,2,false);
    app.page.result(raw,0,2,true);
    assert.equal(app.editor.value,visible+'\n');
    app.send();
    assert.deepEqual(ranges(app),[[visible,0,2*rate]]);
    assert.equal(app.boxes[0].ranges[0].recognitionSource.text,raw);
  }
});

test('手入力の句点とその後の手入力は、Azureが句点付きで確定しても残る',()=>{
  for(const manual of ['。','。\n次の手入力']){
    const app=desk();app.page.begin();app.page.add(new Int16Array(rate*2));
    const interim='本件につきましては';
    app.page.result(interim,0,1.5,false);
    app.edit(interim.length,interim.length,manual);
    app.page.result(interim+'。',0,2,true,[],[[interim+'。',0,2]]);
    assert.equal(app.editor.value,interim+manual+'\n');
    app.send();
    assert.deepEqual(ranges(app),[[interim+'。',0,rate*2]]);
  }
});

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

test('同じAzure結果のもう一方の語時刻が表示語を一意に補う場合だけ、F12でその語末を使う',()=>{
  const words=[['開会',0,.30],['は',.30,.50],['えーあい',.53,.95],['講演',1.25,1.60],['です',1.60,2]];
  for(const [text,display,expected] of [
    ['開会はＡＩ講演です',[['ＡＩ',.53,.95]],.95],
    ['開会はＡＩ講演です',[['ＡＩ',.53,1.4]],1.25], // conflicting with 講演
    ['開会はＡＩＡＩ講演です',[['ＡＩ',.53,.95]],.875], // cannot identify which ＡＩ
  ]){
    for(const [final,lexical,shown] of [[false,words,display],[true,words,display],[true,display,words]]){
      const app=desk();app.page.begin();app.page.add(new Int16Array(2*rate));
      app.page.result(text,0,2,final,lexical,shown);
      app.edit(5,5,'\n');app.send();app.send();
      assert.deepEqual(ranges(app),[[text.slice(0,5),0,expected*rate],[text.slice(5),expected*rate,2*rate]]);
    }
  }
});

test('閉じかぎ括弧に語時刻がない場合もデスクが選んだ発音済みの語末で切り、残りの録音を次の箱に渡す',()=>{
  for(const [text,split] of [['「開会」続いて',4],['（開会）続いて',4],['『開会』。続いて',5]]){
    const app=desk();app.page.begin();app.page.add(new Int16Array(2*rate));
    app.page.result(text,0,2,true,[['開会',.15,.65],['続いて',1.2,2]]);
    app.edit(split,split,'\n');app.send();app.send();
    assert.deepEqual(ranges(app),[[text.slice(0,split),0,10400],[text.slice(split),10400,32000]]);
  }
  const app=desk();app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('「開会」。続いて',0,2,true,[['開会',.15,.65],['」',.8,.9],['続いて',1.2,2]]);
  app.edit(5,5,'\n');app.send();app.send();
  assert.deepEqual(ranges(app),[['「開会」。',0,14400],['続いて',14400,32000]]);
});

test('確定語の後の句点でF12を押しても語の終了時刻を維持し、残りの原音は次の箱に入る',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('晴れ',.4,1,false);
  app.page.result('晴れ。',.4,1.35,true,[['晴れ',.4,1.1]]);
  app.send();
  assert.deepEqual(ranges(app),[['晴れ',0,17600]]);
  app.page.result('次。',1.42,2,true,[['次',1.42,2]]);
  app.send();
  assert.deepEqual(ranges(app),[['晴れ',0,17600],['次',17600,32000]]);
});

test('最終語をデスクが書き換えた箱には元の語末の時刻を強制しない',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('晴れ',.4,1,false);
  app.page.result('晴れ。',.4,1.35,true,[['晴れ',.4,1.1]]);
  app.edit(1,2,'天');
  app.send();
  assert.deepEqual(ranges(app),[['晴天',0,21600]]);
});

test('IMEで複数語を変換してから改行しても、各箱が対応するAzureの語時刻で切れる',()=>{
  for(const [reading,term,boundary] of [['こうえん','公演',.8],['こうえん','公演',.55],['こんさーと','コンサート',.55]]){
    const app=desk();
    app.page.begin();app.page.add(new Int16Array(2*rate));
    const original='とうきょう'+reading;
    app.page.result(original,0,1.6,true,[['とうきょう',0,boundary],[reading,boundary,1.6]]);
    app.editor.setSelectionRange(0,original.length);
    app.editor.dispatchEvent(new Event('compositionstart'));
    app.edit(0,original.length,'東京'+term);
    app.editor.dispatchEvent(new Event('compositionend'));
    app.edit(2,2,'\n');app.send();app.send();
    assert.deepEqual(ranges(app),[['東京',0,boundary*rate],[term,boundary*rate,25600]]);
    assert.ok(app.boxes.every(box=>box.approx));
  }
});

test('「4月21日｜に、」は読点を同時に変換しても後から加えても、助詞の前の同じ原音で切れる',()=>{
  const pcm=Int16Array.from({length:27200},(_,i)=>i<25600?500:-1600);
  for(const commaInComposition of [true,false]){
    const app=desk();app.page.begin();app.page.add(pcm.slice());
    const reading='しがつにじゅういちにちに';
    app.page.result(reading,0,1.7,true,[['しがつ',0,.5],['にじゅういちにち',.5,1.6],['に',1.6,1.7]]);
    app.editor.setSelectionRange(0,reading.length);
    app.editor.dispatchEvent(new Event('compositionstart'));
    app.edit(0,reading.length,commaInComposition?'4月21日に、':'4月21日に');
    app.editor.dispatchEvent(new Event('compositionend'));
    if(!commaInComposition)app.edit(6,6,'、');
    app.edit(5,5,'\n');app.send();app.send();
    assert.deepEqual(ranges(app),[['4月21日',0,25600],['に、',25600,27200]]);
    assert.deepEqual(app.captures[0].pcm,pcm);
  }
});

test('句読点を含むIME変換と改行の後に届く語時刻も、F12時点の音声に反映される',()=>{
  const app=desk();app.page.begin();app.page.add(new Int16Array(27200));
  const reading='しがつにじゅういちにちに';
  app.page.result(reading,0,1.7,false);
  app.editor.setSelectionRange(0,reading.length);
  app.editor.dispatchEvent(new Event('compositionstart'));
  app.edit(0,reading.length,'4月21日に、');
  app.editor.dispatchEvent(new Event('compositionend'));
  app.edit(5,5,'\n');
  app.page.result(reading,0,1.7,true,[['しがつ',0,.5],['にじゅういちにち',.5,1.6],['に',1.6,1.7]]);
  app.send();app.send();
  assert.deepEqual(ranges(app),[['4月21日',0,25600],['に、',25600,27200]]);
});

test('語時刻がない置換の中も順に分け、再編集と手入力だけの挿入を区別する',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('あいうえ',0,1.6,false);
  app.edit(0,4,'甲乙');
  app.edit(0,1,'甲子');
  app.edit(1,1,'\n');
  app.send();
  assert.deepEqual(ranges(app),[['甲',0,6400]]);
  app.edit(1,1,'\n');app.send();app.send();
  assert.deepEqual(ranges(app),[['甲',0,6400],['子',6400,12800],['乙',12800,25600]]);
  app.edit(0,0,'手入力');app.send();
  assert.deepEqual(ranges(app).at(-1),['手入力',25600,25600]);
});

test('IME変換中に到着した確定語時刻はF12で使い、確定を待つ操作は要らない',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('とうきょうこうえん',0,1.6,false);
  app.editor.setSelectionRange(0,9);
  app.editor.dispatchEvent(new Event('compositionstart'));
  app.edit(0,9,'東京公演');
  app.page.result('とうきょうこうえん',0,1.6,true,[['とうきょう',0,.55],['こうえん',.55,1.6]]);
  app.editor.dispatchEvent(new Event('compositionend'));
  app.edit(2,2,'\n');app.send();app.send();
  assert.deepEqual(ranges(app),[['東京',0,8800],['公演',8800,25600]]);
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

test('F12で送った「ほんじつは」はAzureが漢字に直しても戻らず、続く「開会します」だけが残る',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('ほんじつは',0,.6,false);
  app.send();
  const first=['ほんじつは',0,9600];
  assert.deepEqual(ranges(app),[first]);
  app.page.result('本日は',0,.6,false);
  assert.equal(app.editor.value,'');
  app.page.result('本日は開会します',0,1.5,false);
  assert.equal(app.editor.value,'開会します');
  app.page.result('本日は開会します。',0,2,true,[
    ['本日',0,.52],['は',.52,.65],['開会',.70,1.26],['します',1.26,1.81],
  ]);
  assert.equal(app.editor.value,'開会します。\n');
  app.send();
  assert.deepEqual(ranges(app),[first,['開会します。',9600,28960]]);
});

test('途中で改行して先頭を送った後、その部分の表記が変わっても、手元の「します」は一度だけ残る',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('総会をかいかいします',0,1.1,false);
  app.edit(7,7,'\n');app.send();
  assert.equal(app.editor.value,'します');
  app.page.result('総会を開会します',0,1.23,false);
  assert.equal(app.editor.value,'します');
  app.page.result('総会を開会します。',0,1.55,true);
  assert.equal(app.editor.value,'します。\n');
  app.send();
  assert.deepEqual(app.boxes.map(box=>box.text),['総会をかいかい','します。']);
});

test('同じ発話を2回F12で送った後、Azureが何度短くして戻しても送信済みの文は再表示されない',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(3*rate));
  app.page.result('これより',0,.45,false);app.send();
  app.page.result('これより株主総会を',0,1.1,false);
  assert.equal(app.editor.value,'株主総会を');
  app.send();
  const sent=[['これより',0,7200],['株主総会を',7200,17600]];
  assert.deepEqual(ranges(app),sent);
  for(const [text,finish,expected] of [
    ['これ',1.15,''],['これより株主総会を',1.3,''],
    ['これより株主',1.4,''],['これより株主総会を開会',1.6,'開会'],
  ]){
    app.page.result(text,0,finish,false);
    assert.equal(app.editor.value,expected,text);
  }
  app.page.result('これより株主総会を開会します。',0,2.1,true);
  assert.equal(app.editor.value,'開会します。\n');
  app.send();
  assert.deepEqual(ranges(app),[...sent,['開会します。',17600,33600]]);
});

test('実際に繰り返した「はい」は同じ発話の2回目も、次の発話でも送れる',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('はい',0,.35,false);app.send();
  app.page.result('は',0,.4,false);
  assert.equal(app.editor.value,'');
  app.page.result('はいはい',0,.7,false);
  assert.equal(app.editor.value,'はい');app.send();
  app.page.result('はいはい。',0,.85,true,[['はい',0,.35],['はい',.4,.7]]);
  assert.equal(app.editor.value,'');
  app.page.result('はい',1,1.35,false);
  assert.equal(app.editor.value,'はい');
  app.page.result('はい。',1,1.45,true,[['はい',1,1.35]]);
  app.send();
  assert.deepEqual(ranges(app),[['はい',0,5600],['はい',5600,11200],['はい。',11200,21600]]);
});

test('「きょう」の送信位置と確定語「今日」の末尾が一致したとき、続きだけを戻す',()=>{
  for(const revisedInterim of [false,true]){
    const app=desk();
    app.page.begin();app.page.add(new Int16Array(2*rate));
    app.page.result('きょう',0,.45,false);app.send();
    if(revisedInterim){
      app.page.result('今日は晴れ',0,1.02,false,[['今日は晴れ',0,1.02]]);
      assert.ok(app.editor.value.endsWith('は晴れ'),app.editor.value);
    }
    app.page.result('今日は晴れです。',0,1.8,true,[
      ['今日',0,.45],['は',.45,.63],['晴れ',.63,1.15],['です',1.15,1.8],
    ]);
    assert.equal(app.editor.value,'は晴れです。\n');
    app.send();
    assert.deepEqual(ranges(app),[['きょう',0,7200],['は晴れです。',7200,28800]]);
  }
});

test('確定語の時刻が欠ける・ずれる・語中にあたる場合も、手掛かりのない続きは失われず送れる',()=>{
  for(const words of [
    [],
    [['今日',0,.60],['は',.60,.74],['晴れ',.74,1.15],['です',1.15,1.8]],
    [['今日は',0,.675],['晴れ',.675,1.15],['です',1.15,1.8]],
    [['今日',0,.45],['晴れ',.70,1.15],['です',1.15,1.8]],
  ]){
    const app=desk();
    app.page.begin();app.page.add(new Int16Array(2*rate));
    app.page.result('きょう',0,.45,false);app.send();
    app.page.result('今日は晴れです。',0,1.8,true,words);
    const draft=app.editor.value.trimEnd();
    assert.ok(draft.endsWith('は晴れです。'),draft);
    app.send();
    assert.deepEqual(ranges(app),[['きょう',0,7200],[draft,7200,28800]]);
  }
});

test('IME変換中は確定結果を保留し、変換終了後に未編集の続きだけを更新する',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('いま開会します',0,1.1,false);
  app.editor.setSelectionRange(0,2);
  app.editor.dispatchEvent(new Event('compositionstart'));
  app.edit(0,2,'ただ今');
  app.page.result('いま開会します。',0,1.4,true);
  assert.equal(app.editor.value,'ただ今開会します');
  app.editor.dispatchEvent(new Event('compositionend'));
  assert.equal(app.editor.value,'ただ今開会します。\n');
  app.send();
  assert.deepEqual(app.boxes.map(box=>box.text),['ただ今開会します。']);
});

test('早期送信後の短縮・再表示でもIME変換した表記とデスクの改行を維持する',()=>{
  const app=desk();
  app.page.begin();app.page.add(new Int16Array(3*rate));
  app.page.result('ただいま',0,.4,false);app.send();
  app.page.result('ただいま議案についてせつめい',0,1.6,false);
  app.edit(6,6,'\n');
  app.editor.setSelectionRange(7,11);
  app.editor.dispatchEvent(new Event('compositionstart'));
  app.edit(7,11,'説明');
  app.page.result('ただ',0,1.7,false);
  app.page.result('ただいま議案についてせつめいします',0,2.1,false);
  assert.equal(app.editor.value,'議案について\n説明');
  app.editor.dispatchEvent(new Event('compositionend'));
  assert.equal(app.editor.value,'議案について\n説明します');
  app.page.result('ただいま議案についてせつめいします。',0,2.3,true);
  app.send();app.send();
  assert.deepEqual(app.boxes.map(box=>box.text),['ただいま','議案について','説明します。']);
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

function issueConflictingFinal(app){
  app.page.begin();app.page.add(new Int16Array(3*rate));
  app.page.result('きょう',0,.45,false);app.send();
  app.page.result('きょう挨拶',0,.9,false);
  assert.equal(app.editor.value,'挨拶');
  app.edit(0,2,'冒頭発言');
  app.page.result('今日は晴れです。',0,1.8,true);
  assert.ok(app.editor.value.includes('冒頭発言'));
  assert.ok(!app.editor.value.includes('挨拶'));
  assert.equal(app.get('unmatched-text').value,'今日は晴れです。');
}

test('手修正と矛盾した確定原文から選んだ続きは、後から届いた発話より先に音声と一緒に戻せる',()=>{
  const app=desk();
  issueConflictingFinal(app);
  const field=app.get('unmatched-text');
  // The desk chooses to replace its own working text with the recovered continuation.
  app.edit(0,app.editor.value.length,'');
  app.page.result('次の議案',1.8,2.4,false);
  field.setSelectionRange(2,field.value.length);
  field.dispatchEvent(new Event('select'));
  assert.equal(app.get('unmatched-restore').disabled,false);
  app.get('unmatched-restore').click();
  assert.equal(app.editor.value,'は晴れです。\n次の議案');
  assert.equal(app.get('unmatched-finals').hidden,true);
  app.page.result('次の議案です。',1.8,2.6,true);
  app.send();app.send();
  assert.deepEqual(ranges(app),[['きょう',0,7200],['は晴れです。',7200,28800],['次の議案です。',28800,41600]]);
});

test('後続をF12で送った後も曖昧だった確定原文を確認でき、過去の音を再割り当てしない',()=>{
  const app=desk();
  issueConflictingFinal(app);
  app.send();
  app.page.result('次',1.8,2.4,true);app.send();
  const published=ranges(app);
  const field=app.get('unmatched-text');
  assert.equal(field.value,'今日は晴れです。');
  field.setSelectionRange(2,field.value.length);
  field.dispatchEvent(new Event('select'));
  assert.equal(app.get('unmatched-restore').disabled,true);
  app.get('unmatched-restore').click();
  assert.equal(app.editor.value,'');
  assert.deepEqual(ranges(app),published);
  assert.equal(app.boxes.at(-1).text,'次');
  app.get('unmatched-done').click();
  assert.equal(app.get('unmatched-finals').hidden,true);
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
  assert.deepEqual(app.captures.map(c=>c.startsRun),[true,false]);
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
  assert.deepEqual(app.captures.map(c=>[c.start,c.startsRun]),[[0,true],[16000,true]]);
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

test('別表記に縮んだ途中認識が段階的に伸びても、送信済みの語を2箱目に入れない',()=>{
  for(const [sent,rewrite,ending,tail] of [
    ['本日の議案','ほんじつ','の議案','について'],
    ['第一会場','だいいち','会場','の入口'],
    ['今日も','きょう','も','ありがとうございました'],
    ['本日の議案','ほんじつ','の議案','の議案'],
  ]){
    const app=desk();app.page.begin();app.page.add(new Int16Array(3*rate));
    app.page.result(sent,0,1,false);app.send();
    // These revisions still describe the same submitted audio.
    app.page.result(rewrite,0,1,false);
    for(let i=1;i<=ending.length;i++){
      app.page.result(rewrite+ending.slice(0,i),0,1,false);
      assert.equal(app.editor.value,'',rewrite+ending.slice(0,i));
    }
    app.page.result(rewrite+ending+tail,0,1.7,false);
    assert.equal(app.editor.value,tail);app.send();
    app.page.result(sent+tail+'。',0,1.8,true,[[sent,0,1],[tail,1,1.75]]);
    assert.equal(app.editor.value,'');
    app.page.result('次の議案',1.9,2.4,false);
    assert.equal(app.editor.value,'次の議案');
    assert.deepEqual(app.boxes.map(box=>box.text),[sent,tail]);
  }
});

test('短縮で表記が変わった後に元の送信済み文字列が戻れば続きはすぐ使える',()=>{
  const app=desk();app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('本日の議案',0,1,false);app.send();
  app.page.result('ほん',0,1.1,false);
  app.page.result('本日の議案について',0,1.7,false);
  assert.equal(app.editor.value,'について');app.send();
  app.page.result('本日の議案について。',0,1.8,true);
  assert.equal(app.editor.value,'');
  assert.deepEqual(app.boxes.map(box=>box.text),['本日の議案','について']);
});

test('F12と近接する確定語末が一つなら続きを絞れ、二つあっても新しい発言は送れる',()=>{
  for(const [start,wordEnd] of [[0,.451],[0,.44],[0,.47],[.01,.45]]){
    const app=desk();app.page.begin();app.page.add(new Int16Array(2*rate));
    app.page.result('きょう',0,.45,false);app.send();
    app.page.result('今日は晴れです。',start,1.8,true,[
      ['今日',start,wordEnd],['は',wordEnd,.62],['晴れ',.62,1.24],['です',1.24,1.8],
    ]);
    assert.equal(app.editor.value,'は晴れです。\n');app.send();
    assert.deepEqual(ranges(app),[['きょう',0,7200],['は晴れです。',7200,28800]]);
  }
  const ambiguous=desk();ambiguous.page.begin();ambiguous.page.add(new Int16Array(2*rate));
  ambiguous.page.result('きょう',0,.45,false);ambiguous.send();
  ambiguous.page.result('今日は晴れです。',0,1.8,true,[
    ['今日',0,.44],['は',.44,.465],['晴れ',.47,1.24],['です',1.24,1.8],
  ]);
  const draft=ambiguous.editor.value.trimEnd();
  assert.ok(draft.endsWith('晴れです。'),draft);
  ambiguous.send();assert.equal(ambiguous.boxes.at(-1).text,draft);
});

test('別表記の末尾が同じでも、確定語の時刻が示す実際の繰り返しは残す',()=>{
  const app=desk();app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('今日も',0,1,false);app.send();
  app.page.result('きょう',0,1.08,false);
  app.page.result('きょうも',0,1.36,false);
  app.page.result('きょうも。',0,1.4,true,[['きょう',0,1.01],['も',1.04,1.36]]);
  assert.equal(app.editor.value,'も\n');app.send();
  assert.deepEqual(ranges(app),[['今日も',0,16000],['も',16000,21760]]);
});

test('表記が切り替わっても、新たな語の先頭が送信済み語の末尾と同じだけでは削らない',()=>{
  for(const [sent,rewritten,newWords] of [
    ['はい','ハイ','いまから議事に入ります'],
    ['次の会','次の回','会長の挨拶です'],
    ['とうきょう','東京','うまくいく'],
    ['おおやま','大山','やまへ'],
    ['日本銀行','日銀','銀行各社への調査を発表しました'],
  ]){
    const app=desk();app.page.begin();app.page.add(new Int16Array(3*rate));
    app.page.result(sent,0,1,false);app.send();
    app.page.result(rewritten,0,1,false);
    assert.equal(app.editor.value,'');
    app.page.result(rewritten+newWords,0,2.5,false);
    assert.equal(app.editor.value,newWords);app.send();
    app.page.result(rewritten+newWords+'。',0,2.6,true);
    assert.deepEqual(app.boxes.map(box=>box.text),[sent,newWords]);
  }
});

test('短い読みが数回に分かれて伸びても、続きは確定後も途中でも通常欄で送れる',()=>{
  const app=desk();app.page.begin();app.page.add(new Int16Array(3*rate));
  app.page.result('本日の議案',0,1,false);app.send();
  for(const [text,finish] of [['ほん',1.05],['ほんじつ',1.12],['ほんじつの',1.21],['ほんじつのぎあん',1.3]]){
    app.page.result(text,0,finish,false);
  }
  const final='ほんじつのぎあんについてせつめいします。';
  app.page.result(final,0,2.6,true);
  const draft=app.editor.value.trimEnd();
  assert.ok(draft.endsWith('についてせつめいします。'),draft);
  app.send();assert.deepEqual(app.boxes.map(box=>box.text),['本日の議案',draft]);
  const second=desk();second.page.begin();second.page.add(new Int16Array(3*rate));
  second.page.result('本日の議案',0,1,false);second.send();
  for(const [text,finish] of [['ほん',1.05],['ほんじつ',1.12],['ほんじつの',1.21],['ほんじつの議案',1.3]]){
    second.page.result(text,0,finish,false);
  }
  second.page.result('ほんじつの議案について',0,1.7,false);
  const partial=second.editor.value;
  assert.ok(partial.endsWith('について'),partial);
  second.send();assert.deepEqual(second.boxes.map(box=>box.text),['本日の議案',partial]);
});

test('「知事」を送った後、かなに変わった途中認識の続きと本当に繰り返した「知事」をF12で送れる',()=>{
  for(const continuation of ['と会談しました','知事の判断です']){
    const app=desk();app.page.begin();app.page.add(new Int16Array(3*rate));
    app.page.result('知事',0,1,false);app.send();
    app.page.result('ちじ',0,1.01,false);
    const start=continuation==='と会談しました'?'と':'知事の';
    app.page.result('ちじ'+start,0,1.35,false);
    assert.ok(app.editor.value.endsWith(start),app.editor.value);
    app.page.result('ちじ'+continuation,0,2.8,false);
    const draft=app.editor.value;
    assert.ok(draft.endsWith(continuation),draft);
    app.send();
    assert.deepEqual(app.boxes.map(box=>box.text),['知事',draft]);
    assert.equal(app.boxes[1].audioRange.start,rate);
    assert.ok(app.boxes[1].audioRange.end>rate);
  }
});

test('別表記の途中認識が送信位置を30ミリ秒越えたとき、時刻が近いだけで新しい助詞を隠さない',()=>{
  const app=desk();app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('知事',0,1,false);app.send();
  app.page.result('ちじと',0,1.03,false);
  const visible=app.editor.value;
  assert.ok(visible.endsWith('と'),visible);
  app.send();
  assert.deepEqual(app.boxes.map(box=>box.text),['知事',visible]);
});

test('F12後の一文字の入力・取り消しや改行・手入力原稿を保ちながら、新しい途中認識を送れる',()=>{
  for(const manual of ['','\n','予定稿：']){
    const app=desk();app.page.begin();app.page.add(new Int16Array(3*rate));
    app.page.result('知事',0,1,false);app.send();
    app.edit(0,0,'仮');
    // Backspace from a collapsed caret, as when cancelling a one-character draft.
    app.editor.setSelectionRange(1,1);app.editor.onbeforeinput();
    app.editor.setRangeText('',0,1);app.editor.setSelectionRange(0,0);app.editor.oninput();
    if(manual)app.edit(0,0,manual);
    app.page.result('知事',0,1.02,false);
    assert.equal(app.editor.value,manual);
    app.page.result('ちじ',0,1.06,false);
    app.page.result('ちじと会談しました',0,2.2,false);
    assert.ok(app.editor.value.startsWith(manual),JSON.stringify(app.editor.value));
    assert.ok(app.editor.value.endsWith('と会談しました'),app.editor.value);
    const expected=app.editor.value.trimStart();
    app.send();
    assert.deepEqual(app.boxes.map(box=>box.text),['知事',expected]);
  }
});

test('早期送信後にデスクが引用の誤字を直しても、同じ語の実際の再発言を送れる',()=>{
  const app=desk();app.page.begin();app.page.add(new Int16Array(4*rate));
  app.page.result('知事',0,.8,false);app.send();
  app.page.result('知事は「辞意」と',0,1.8,false);
  assert.equal(app.editor.value,'は「辞意」と');
  app.edit(2,4,'自衛');
  app.page.result('知事は「辞意」と知事に伝えた',0,2.8,false);
  assert.equal(app.editor.value,'は「自衛」と知事に伝えた');
  app.send();
  assert.deepEqual(app.boxes.map(box=>box.text),['知事','は「自衛」と知事に伝えた']);
  app.page.result('知事は「辞意」と知事に伝えた。',0,3,true);
  app.send();
  assert.equal(app.boxes.length,2);
});

test('別の録音区間では、前の箱と同じ語の最初の一文字から再び送れる',()=>{
  const app=desk();app.page.begin();app.page.add(new Int16Array(2*rate));
  app.page.result('知事',0,.75,false);app.send();
  app.page.result('知',.76,1,false);
  assert.equal(app.editor.value,'知');
  app.page.result('知事',.76,1.28,true,[['知事',.76,1.28]]);
  assert.equal(app.editor.value,'知事\n');app.send();
  assert.deepEqual(ranges(app),[['知事',0,12000],['知事',12000,20480]]);
});

test('先頭行のF12後に途中認識が巻き戻っても、すでに表示中の次の行をその場で送れる',()=>{
  for(const [left,right,revised] of [
    ['閉会の挨拶','挨拶は','へいかいのあいさつ'],
    ['知事','と','ちじ'],
    ['知事','と会談','ちじ'],
  ]){
    for(const sendAt of ['元の先頭','別表記','続き','元の表記の続き']){
      const app=desk();app.page.begin();app.page.add(new Int16Array(3*rate));
      app.page.result(left+right,0,1.1,false);
      app.edit(left.length,left.length,'\n');app.send();
      assert.equal(app.editor.value,right);
      app.page.result(left[0],0,1.13,false);
      assert.ok(app.editor.value.includes(right),app.editor.value);
      if(sendAt!=='元の先頭'){
        app.page.result(revised,0,1.2,false);
        assert.ok(app.editor.value.includes(right),app.editor.value);
      }
      if(sendAt==='続き'){
        app.page.result(revised+right+'です',0,1.8,false);
        assert.ok(app.editor.value.endsWith(right+'です'),app.editor.value);
      }
      if(sendAt==='元の表記の続き'){
        app.page.result(left+right+'です',0,1.8,false);
        assert.equal(app.editor.value,right+'です');
      }
      const visible=app.editor.value;app.send();
      assert.deepEqual(app.boxes.map(box=>box.text),[left,visible]);
      assert.equal(app.boxes[1].audioRange.start,app.boxes[0].audioRange.end);
      assert.ok(app.boxes[1].audioRange.end>app.boxes[1].audioRange.start);
    }
  }
});

test('未送信の次の行がある状態で別の音声区間が始まっても、前の行と新しい第一声を順に送れる',()=>{
  for(const manual of [false,true]){
    const app=desk();app.page.begin();app.page.add(new Int16Array(3*rate));
    app.page.result('知事と会談',0,1.1,false);
    app.edit(2,2,'\n');app.send();
    if(manual)app.edit(1,3,'会見');
    const line=manual?'と会見':'と会談';
    app.page.result('知',1.2,1.4,false);
    assert.equal(app.editor.value.replaceAll('\n',''),line+'知');
    app.page.result('知事です',1.2,2,false);
    assert.equal(app.editor.value.replaceAll('\n',''),line+'知事です');
    app.send();app.send();
    assert.equal(app.boxes[0].text,'知事');
    assert.equal(app.boxes.slice(1).map(box=>box.text).join(''),line+'知事です');
    for(let i=1;i<app.boxes.length;i++){
      assert.equal(app.boxes[i].audioRange.start,app.boxes[i-1].audioRange.end);
    }
  }
});

test('表記が変わって2回F12を押した発話は、元の表記で確定しても既送原稿を再送せず、新しい続きは残す',()=>{
  for(const [intermediate,extra] of [[false,''],[true,''],[false,'続きです'],[true,'、本日の議案について']]){
    const app=desk();app.page.begin();app.page.add(new Int16Array(3*rate));
    app.page.result('本日の議案',0,1,false);app.send();
    if(intermediate)app.page.result('ほんじつ',0,1.1,false);
    app.page.result('ほんじつの議案について',0,1.7,false);
    const secondText=app.editor.value;
    assert.ok(secondText.endsWith('について'),secondText);app.send();
    const previous=ranges(app);
    assert.deepEqual(app.boxes.map(box=>box.text),['本日の議案',secondText]);
    const words=[['本日',0,.4],['の',.4,.51],['議案',.51,1],['について',1,1.8]];
    if(extra)words.push([extra.replace(/^、/u,''),1.8,2.5]);
    app.page.result('本日の議案について'+extra+'。',0,extra?2.5:1.8,true,words);
    const visible=extra==='続きです'?'続きです。':extra;
    assert.equal(app.editor.value,visible?visible+'\n':'');
    app.send();
    assert.deepEqual(ranges(app).slice(0,2),previous);
    assert.deepEqual(app.boxes.slice(2).map(box=>box.text),visible?[visible]:[]);
  }
});

test('2箱目のF12後、語時刻がなく別表記が同じ語で終わるだけなら、再発話の可能性を残す',()=>{
  const app=desk();app.page.begin();app.page.add(new Int16Array(3*rate));
  app.page.result('本日の議案',0,1,false);app.send();
  app.page.result('ほんじつの議案について',0,1.7,false);app.send();
  app.page.result('本日の議案について。',0,2.2,true);
  assert.equal(app.editor.value,'について\n');app.send();
  assert.equal(app.boxes[2].text,'について');
  assert.deepEqual([app.boxes[2].audioRange.start,app.boxes[2].audioRange.end],[27200,35200]);
});

test('途中の語の直後へ打ち足した読点と続きが、どちらも一度だけ残る',()=>{
  const app=desk();app.page.begin();app.page.add(new Int16Array(3*rate));
  app.page.result('知事',0,.75,false);app.send();
  app.page.result('知事と',0,.85,false);app.edit(1,1,'、');
  app.page.result('知事と会談します',0,1.6,false);
  assert.equal(app.editor.value,'と、会談します');
});

test('既送信の末尾が特定できても、手修正と矛盾するAzureの確定原文は回収できる',()=>{
  const timed=[['今日',0,.451],['は',.451,.58],['晴れ',.58,1.28],['です',1.28,1.8]];
  for(const [final,words] of [['今日は晴れです。',timed],['きょうは晴れです。',[]]]){
    for(const interim of [false,true]){
      const app=desk();app.page.begin();app.page.add(new Int16Array(2*rate));
      app.page.result('きょう',0,.45,false);app.send();
      app.page.result('きょう挨拶',0,.90,false);app.edit(0,2,'冒頭発言');
      if(interim)app.page.result(final.slice(0,-1),0,1.75,false);
      app.page.result(final,0,1.8,true,words);
      assert.ok(app.editor.value.includes('冒頭発言'));
      assert.ok(app.editor.value.includes('は晴れです') || app.get('unmatched-text').value===final);
      assert.deepEqual(ranges(app),[['きょう',0,7200]]);
    }
  }
});

test('デスクが直して送った人名は、発話の後の位置で引用されたら同じ表記も読みも取り除かない',()=>{
  for(const quoted of ['佐藤','さとう']){
    const app=desk();app.page.begin();app.page.add(new Int16Array(3*rate));
    app.page.result('さとう',0,.7,false);
    app.edit(0,3,'佐藤');app.send();
    const continuation='と申します。「'+quoted+'」です';
    app.page.result('さとう'+continuation,0,2.4,false);
    assert.equal(app.editor.value,continuation);
    app.send();
    assert.deepEqual(app.boxes.map(box=>box.text),['佐藤',continuation]);
    app.page.result('さとう'+continuation+'。',0,2.6,true);
    app.send();assert.equal(app.boxes.length,2);
  }
});
