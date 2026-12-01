'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {buffer} = require('node:stream/consumers');
const createBoxes = require('../boxes');

function fixture(t, {available=true, standard=false}={}) {
  const submissions=[];
  const ai = {available, accept(data){ submissions.push(data); },status(){}};
  const boxes = createBoxes(()=>({emit(){}}),standard ? {} : {mode:'complete-ai',ai});
  t.after(()=>boxes.dispose());
  function connect(id) {
    const listeners=new Map();
    boxes.connect({id,data:{},on:(name,cb)=>listeners.set(name,cb)});
    return Object.assign((name,data)=>new Promise(resolve=>listeners.get(name)(data,resolve)),{listeners});
  }
  return {boxes,submissions,connect};
}

function box(key,start,end,playStart=start,text='話',options={}) {
  return {key,version:1,text,forReview:true,audioRange:{session:'a',start,end,playStart,silenceOnly:false,...options}};
}

test('room PCM uses exact sample addresses for retries, ownership, storage and review playback',async t=>{
  const {boxes,submissions,connect}=fixture(t);
  const desk=connect('desk'), other=connect('other');
  const bytes=Buffer.from(Array.from({length:48},(_,i)=>i+1));
  const upload=(start,pcm)=>desk('deskPcm',{session:'a',start,pcm});
  assert.equal((await desk('joinDesk',{})).audioContinuity,1);
  assert.equal((await other('deskPcm',{session:'a',start:0,pcm:bytes})).ok,false);
  assert.equal((await other('deskPcmState',{})).ok,false);
  assert.equal((await upload(2,bytes)).end,0);
  assert.equal((await upload(0,bytes.subarray(0,16))).end,8);
  assert.equal((await upload(3,bytes.subarray(6,30))).end,15);
  assert.equal((await upload(0,bytes.subarray(0,16))).end,15);
  assert.equal((await upload(3,Buffer.alloc(30))).ok,false);
  assert.equal((await upload(15,bytes.subarray(30))).end,24);
  assert.equal((await desk('publishBox',box('a1',0,25))).retryable,true);
  const first=box('a1',0,12,7,'原稿');
  assert.equal((await desk('publishBox',first)).ok,true);
  assert.equal((await desk('publishBox',first)).ok,true);
  assert.equal((await desk('publishBox',{...first,text:'異なる再送'})).ok,false);
  assert.equal((await desk('publishBox',box('skipped',13,24))).ok,false);
  assert.equal((await desk('publishBox',box('overlap',9,24))).ok,false);
  assert.equal((await desk('publishBox',box('a2',12,24,12,''))).ok,true);
  assert.equal(submissions.length,2);
  assert.equal(submissions[1].text,'');
  const state=await desk('deskPcmState',{});
  assert.deepEqual(state.sessions,[{session:'a',end:24,assigned:24}]);
  assert.equal(boxes.openClip(1,2),null);
  const one=await buffer(boxes.openClip(1,1,true).stream());
  const two=await buffer(boxes.openClip(2,1,true).stream());
  assert.deepEqual(Buffer.concat([one.subarray(44),two.subarray(44)]),bytes);
  assert.deepEqual(await buffer(boxes.openClip(1,1).stream()),await boxes.readAiClip(1,1));
  assert.deepEqual((await boxes.readAiClip(1,1)).subarray(44),bytes.subarray(14,24));
  assert.deepEqual(await buffer(boxes.openClip(1,1,true).stream(10,42)),one.subarray(10,43));
  assert.deepEqual(await buffer(boxes.openClip(1,1,true).stream(43,59)),one.subarray(43,60));
  assert.deepEqual(await buffer(boxes.openClip(1,1,true).stream(49,54)),one.subarray(49,55));
  assert.equal(one.readUInt32LE(40),24);
});

test('a zero-audio draft keeps its place and a quiet tail preserves all raw samples',async t=>{
  const {boxes,submissions,connect}=fixture(t,{available:false});
  const desk=connect('d');await desk('joinDesk',{});
  assert.equal((await desk('publishBox',box('txt',0,0))).ok,true);
  assert.equal(submissions[0].skipReason,'no-audio');
  assert.deepEqual(boxes.audioInfo(1,1),{audio:false,rawAudio:false});
  const pcm=Buffer.alloc(32000);
  assert.equal((await desk('deskPcm',{session:'a',start:0,pcm})).ok,true);
  assert.equal((await desk('publishBox',box('quiet',0,16000,0,'',{silenceOnly:true}))).ok,true);
  assert.equal(submissions[1].skipReason,'silence');
  assert.deepEqual(boxes.audioInfo(2,1),{audio:false,rawAudio:true});
  assert.equal(boxes.openClip(2,1),null);
  assert.deepEqual((await buffer(boxes.openClip(2,1,true).stream())).subarray(44),pcm);
});

test('oversize review audio remains one playable box and downloads with bounded range reads',async t=>{
  const {boxes,submissions,connect}=fixture(t);
  const desk=connect('d');await desk('joinDesk',{});
  const chunk=Buffer.alloc(1024 * 1024,7);
  let end=0;
  for(let i=0;i<9;i++) end=(await desk('deskPcm',{session:'a',start:end,pcm:chunk})).end;
  assert.equal((await desk('publishBox',box('long',0,end))).ok,true);
  assert.equal(submissions[0].skipReason,'too-long');
  assert.equal(await boxes.readAiClip(1,1),null);
  const wav=boxes.openClip(1,1);
  assert.equal(wav.length,9*chunk.length+44);
  assert.deepEqual(await buffer(wav.stream(wav.length-3,wav.length-1)),Buffer.from([7,7,7]));
});

test('standard rooms keep the existing protocol, legacy review WAV still plays unmodified',async t=>{
  const standard=fixture(t,{standard:true}).connect('d');
  assert.equal(standard.listeners.has('deskPcm'),false);
  assert.equal((await standard('joinDesk',{})).audioContinuity,undefined);
  const {boxes,connect}=fixture(t);
  const desk=connect('d');await desk('joinDesk',{});
  const clip=Buffer.alloc(88,1);
  assert.equal((await desk('publishBox',{key:'old',text:'旧原稿',version:1,clip,forReview:true})).ok,true);
  assert.deepEqual(await boxes.readAiClip(1,1),clip);
  assert.deepEqual(await buffer(boxes.openClip(1,1).stream(1,39)),clip.subarray(1,40));
});

test('a desk F12 carries the last PCM bytes in the same request, even while a prefix is being saved',async t=>{
  const {boxes,submissions,connect}=fixture(t);
  const desk=connect('d');await desk('joinDesk',{});
  const pcm=Buffer.from(Array.from({length:32},(_,i)=>i*3));
  const first={...box('first',0,12),pcmTail:{start:4,pcm:pcm.subarray(8)}};
  const invalid={...box('invalid',2,12),pcmTail:{start:0,pcm}};
  assert.equal((await desk('publishBox',invalid)).ok,false);
  assert.deepEqual((await desk('deskPcmState',{})).sessions,[]);
  const background=desk('deskPcm',{session:'a',start:0,pcm:pcm.subarray(0,16)});
  const pending=desk('publishBox',first);
  assert.equal(submissions.length,0);
  assert.equal((await background).end,8);
  assert.deepEqual(await pending,{ok:true,pcmEnd:16});
  assert.equal(submissions.length,1);
  assert.deepEqual((await boxes.readAiClip(1,1)).subarray(44),pcm.subarray(0,24));

  assert.deepEqual(await desk('publishBox',first),{ok:true,pcmEnd:16});
  const bad=await desk('publishBox',{...first,pcmTail:{start:4,pcm:Buffer.alloc(24,1)}});
  assert.equal(bad.ok,false);assert.equal(bad.retryable,false);
  const badNew={...box('second',12,20),pcmTail:{start:12,pcm:Buffer.alloc(16,1)}};
  assert.equal((await desk('publishBox',badNew)).ok,false);
  assert.equal(submissions.length,1);
  assert.deepEqual((await desk('deskPcmState',{})).sessions,[{session:'a',end:16,assigned:12}]);
});

test('an inline upload must be authorized, bounded and attached to a matching box',async t=>{
  const {submissions,connect}=fixture(t), desk=connect('d'), other=connect('other');
  await desk('joinDesk',{});
  const first={...box('first',0,3),pcmTail:{start:0,pcm:Buffer.alloc(6)}};
  assert.equal((await other('publishBox',first)).ok,false);
  for(const pcmTail of [
    {start:0,pcm:Buffer.alloc(4)}, {start:4,pcm:Buffer.alloc(6)},
    {start:0,pcm:Buffer.alloc(3)}, {start:0,pcm:Buffer.alloc(1024*1024+2)}
  ]){
    assert.equal((await desk('publishBox',{...first,pcmTail})).ok,false);
  }
  assert.deepEqual((await desk('deskPcmState',{})).sessions,[]);
  assert.equal(submissions.length,0);

  const bg=desk('deskPcm',{session:'a',start:0,pcm:Buffer.alloc(2)});
  const attempted=desk('publishBox',first);
  await desk('leaveDesk',{});
  assert.equal((await bg).ok,true);
  assert.equal((await attempted).ok,false);
  assert.equal(submissions.length,0);
  await other('joinDesk',{});
  assert.deepEqual((await other('deskPcmState',{})).sessions,[{session:'a',end:1,assigned:0}]);
});

test('context replay includes up to half a second on each side, freezes byte ranges, and never changes the AI WAV',async t=>{
  const {boxes,connect}=fixture(t), desk=connect('d');
  await desk('joinDesk',{});
  const pcm=Buffer.alloc(40_000*2);
  for(let i=0;i<40_000;i++) pcm.writeInt16LE(i%30_001,2*i);
  const upload=(start,end)=>desk('deskPcm',{session:'a',start,pcm:pcm.subarray(2*start,2*end)});
  assert.equal((await upload(0,25_000)).ok,true);
  // An entirely different recording cannot provide the still-missing tail.
  assert.equal((await desk('deskPcm',{session:'b',start:0,pcm:Buffer.alloc(90_000,255)})).ok,true);
  assert.equal((await desk('publishBox',box('first',0,8_000,2_000))).ok,true);
  assert.equal((await desk('publishBox',box('second',8_000,24_000,20_000))).ok,true);

  const head=await buffer(boxes.openClip(1,1,false,true).stream());
  assert.deepEqual(head.subarray(44),pcm.subarray(0,2*16_000));
  const partial=boxes.openClip(2,1,false,true);
  const initiallyAvailable=await buffer(partial.stream());
  assert.deepEqual(initiallyAvailable.subarray(44),pcm.subarray(2*12_000,2*25_000));
  const part1=await buffer(partial.stream(0,560));
  assert.equal((await upload(25_000,40_000)).ok,true);
  const pinned=boxes.openClip(2,1,false,true,partial.length);
  const part2=await buffer(pinned.stream(561,pinned.length-1));
  assert.deepEqual(Buffer.concat([part1,part2]),initiallyAvailable);
  assert.deepEqual(await buffer(pinned.stream()),initiallyAvailable);
  assert.equal(initiallyAvailable.readUInt32LE(40),partial.length-44);

  const expanded=boxes.openClip(2,1,false,true);
  assert.deepEqual((await buffer(expanded.stream())).subarray(44),pcm.subarray(2*12_000,2*32_000));
  assert.deepEqual((await buffer(boxes.openClip(2,1,true,true,partial.length).stream())).subarray(44),
    pcm.subarray(2*8_000,2*24_000));
  const normal=await buffer(boxes.openClip(2,1).stream());
  assert.deepEqual(normal.subarray(44),pcm.subarray(2*20_000,2*24_000));
  assert.deepEqual(await boxes.readAiClip(2,1),normal);
  for(const invalid of [123,partial.length-1,expanded.length+2,Infinity]) {
    assert.throws(()=>boxes.openClip(2,1,false,true,invalid),RangeError);
  }
});

test('no-context legacy WAVs and unplayable text-only or silent boxes keep their existing replay behavior',async t=>{
  const {boxes,connect}=fixture(t), desk=connect('d');
  await desk('joinDesk',{});
  const clip=Buffer.alloc(82,48);
  assert.equal((await desk('publishBox',{key:'old',text:'旧原稿',version:1,clip,forReview:true})).ok,true);
  assert.deepEqual(await buffer(boxes.openClip(1,1,false,true,clip.length).stream()),clip);
  assert.equal((await desk('publishBox',box('text',0,0))).ok,true);
  assert.equal((await desk('deskPcm',{session:'a',start:0,pcm:Buffer.alloc(32000)})).ok,true);
  assert.equal((await desk('publishBox',box('quiet',0,16000,0,'',{silenceOnly:true}))).ok,true);
  assert.equal(boxes.openClip(2,1,false,true),null);
  assert.equal(boxes.openClip(3,1,false,true),null);
});
