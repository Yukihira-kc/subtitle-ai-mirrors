'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const DeskPcmUpload = require('../public/desk-pcm-upload');
const DeskAudioJournal = require('../public/desk-audio-journal');

function uploader(call, recovered={chunks:[],boxes:[]}) {
  const errors=[];
  const journal={putPcm:async()=>{},ackPcm:async()=>{},restore:async()=>recovered};
  const upload=new DeskPcmUpload({call,journal,connected:()=>true,report:msg=>errors.push(msg)});
  // Trigger transfers explicitly, without relying on a network retry timer.
  upload.schedule=()=>{};
  return {upload,errors};
}

test('a lost PCM acknowledgement is retried at the same sample; simultaneous F12 flushes agree',async()=>{
  const audio=new Int16Array(70000).map((_,i)=>i%32767);
  const received=new Int16Array(audio.length), starts=[];
  let end=0;
  const {upload}=uploader(async(_,data)=>{
    starts.push(data.start);
    const block=new Int16Array(data.pcm);
    received.set(block,data.start);end=Math.max(end,data.start+block.length);
    if(starts.length===1)throw Error('ack lost');
    return {ok:true,end};
  });
  upload.append('mic',0,audio.subarray(0,5000));
  upload.append('mic',5000,audio.subarray(5000));
  await assert.rejects(upload.flush('mic',5000),/ack lost/);
  await Promise.all([upload.flush('mic',55000),upload.flush('mic',70000)]);
  assert.deepEqual(starts,[0,0,65536]);
  assert.deepEqual(received,audio);
  assert.equal(upload.hasPending(),false);
});

test('reload restores the submitted box before an untranscribed tail and resumes at the acknowledged sample',async()=>{
  const audio=Int16Array.from([1,2,3,4,5,6,7,8]);
  const box={key:'prior/1',version:1,text:'聞こえた行',forReview:true,
    audioRange:{session:'prior',start:0,end:5,playStart:0,silenceOnly:false}};
  const sent=[];
  const {upload}=uploader(async(name,data)=>{
    if(name==='deskPcmState')return {ok:true,sessions:[{session:'prior',end:3,assigned:0}]};
    sent.push(data);return {ok:true,end:data.start+data.pcm.byteLength/2};
  },{chunks:[{session:'prior',start:0,pcm:audio}],boxes:[box]});
  const [text,tail]=await upload.restore('new-session');
  assert.deepEqual(text,box);
  assert.deepEqual(tail.audioRange,{session:'prior',start:5,end:8,playStart:5,silenceOnly:false});
  assert.equal(tail.text,'');
  await upload.flush('prior',8);
  assert.equal(sent.length,1);assert.equal(sent[0].start,3);
  assert.deepEqual(new Int16Array(sent[0].pcm),audio.slice(3));
});

test('F12 sends an unacknowledged last block with the metadata, using one request',async()=>{
  const original=Int16Array.from([11,-24,39,64]);
  const {upload}=uploader(async()=>{throw Error('unexpected extra request')});
  upload.append('mic',0,original);
  const meta={key:'mic/1',text:'テスト',audioRange:{session:'mic',start:0,end:3,playStart:0,silenceOnly:false}};
  let calls=0;
  await upload.publish(meta,async payload=>{
    calls++;
    assert.equal(payload.pcmTail.start,0);
    assert.deepEqual(new Int16Array(payload.pcmTail.pcm),original.slice(0,3));
    return {ok:true,pcmEnd:3};
  });
  assert.equal(calls,1);
  assert.equal(upload.state('mic').confirmed,3);
  assert.equal(upload.hasPending(),true);
});

test('an earlier recording orphan keeps its place ahead of a later recovered draft',async()=>{
  const box={key:'newer/1',text:'後の原稿',audioRange:{session:'newer',start:0,end:3}};
  const {upload}=uploader(async()=>({ok:true,sessions:[
    {session:'older',end:6,assigned:2},{session:'newer',end:3,assigned:0}
  ]}),{chunks:[],boxes:[box]});
  const restored=await upload.restore('current');
  assert.deepEqual(restored.map(b=>[b.audioRange.session,b.text]),[['older',''],['newer','後の原稿']]);
});

test('restart markers survive a reload, F12 splitting a block, and a lost upload acknowledgement',async()=>{
  const chunks=[];
  const journal=new DeskAudioJournal('restart');
  journal.transaction=async(_,__,write)=>write({objectStore:()=>({put:value=>chunks.push(value)})});
  const original=uploader().upload;
  original.journal=journal;
  for(const start of [0,4,8,12])original.append('mic',start,new Int16Array(4),start!==4);
  assert.deepEqual(chunks.map(c=>c.startsRun),[true,false,true,true]);
  const calls=[];
  const {upload}=uploader(async(name,data)=>{
    if(name==='deskPcmState')return {ok:true,sessions:[{session:'mic',end:3,assigned:0}]};
    calls.push(data);
    if(calls.length===1)throw Error('ack lost');
    return {ok:true,end:16};
  },{chunks,boxes:[]});
  await upload.restore('mic');
  await upload.publish({audioRange:{session:'mic',end:10}},async({pcmTail})=>{
    assert.equal(pcmTail.start,3);
    assert.deepEqual(pcmTail.runStarts,[8]);
    return {pcmEnd:10};
  });
  await assert.rejects(upload.flush('mic',16),/ack lost/);
  await upload.flush('mic',16);
  assert.deepEqual(calls.map(c=>[c.start,c.runStarts]),[[10,[12]],[10,[12]]]);
});
