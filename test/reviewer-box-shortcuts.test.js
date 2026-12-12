'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {runInNewContext} = require('node:vm');

const source = readFileSync(require.resolve('../public/reviewer-boxes.js'),'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function reviewer({sending=false, autoplay=true, audio=true}={}) {
  const node = () => ({
    dataset:{}, style:{removeProperty(){}}, closest(){return this;},
    append(){}, prepend(){}, remove(){}, insertBefore(){}, replaceChildren(){},
    setAttribute(){}, removeAttribute(){}, addEventListener(){},
  });
  const controls = {};
  const get = id => controls[id] ||= node();
  const takes = [], clips = [];
  const sandbox = {
    window:{}, AbortController, clearTimeout, setTimeout,
    document:{createElement:node, getElementById:get, activeElement:get('edit')},
    ResizeObserver:class {observe(){}}, AudioContext:class {async resume(){}},
    ReviewerSpeechTempo:class {}, ReviewerSilence:class {},
    // Record only the request. No network, audio decoding or speaker is needed.
    fetchReviewAudio(url){clips.push(url.split('/clips/')[1]);return new Promise(()=>{});},
  };
  runInNewContext(source,sandbox);
  const previous = {id:1,version:1,audio:true,rawAudio:true,delivered:true,acquired:true,aiStatus:'ready'};
  const next = {...previous,id:2,audio,rawAudio:audio,acquired:false};
  let resolveTake;
  const ui = sandbox.window.ReviewerBoxes.create({storageKey:id=>id,token:()=>'',roomId:'local',url:''},{
    available:()=>!sending,
    pendingSendId:()=>sending ? 'send-all-1' : null,
    take(id){takes.push(id);return new Promise(resolve=>{resolveTake=resolve;});},
  });
  ui.load('complete-ai',[previous,next],previous.id);
  get('ai-auto-play').checked=autoplay;
  return {ui,takes,clips,next,
    confirm(id='send-all-1'){sending=false;ui.finishQueued(id);},
    async ack(ok=true){resolveTake({ok,box:{...next,acquired:true}});await flush();},
  };
}

test('F1 during send-all reserves exactly one box and normally autoplays only after both acknowledgements', async () => {
  const r = reviewer({sending:true});
  r.ui.takeNext();
  r.ui.takeNext();
  assert.deepEqual(r.takes,[]);
  r.confirm();
  r.confirm();
  assert.deepEqual(r.takes,[2]);
  assert.deepEqual(r.clips,[]);
  await r.ack();
  assert.deepEqual(r.clips,['2?version=1&compact=1']);
});

test('a canceled send, disconnected reviewer or changed box cannot release a reservation', () => {
  for (const cancel of [
    r=>r.ui.finishQueued(), r=>r.confirm('unrelated'), r=>r.ui.disconnect(),
    r=>r.ui.update({...r.next,version:2}), r=>r.ui.update({...r.next,acquired:true}),
  ]) {
    const r = reviewer({sending:true});
    r.ui.takeNext();
    r.ui.replay();
    cancel(r);
    r.confirm();
    assert.deepEqual(r.takes,[]);
    assert.deepEqual(r.clips,[]);
  }
});

test('F2 while queued or acquiring plays only the new context after success, independent of autoplay', async () => {
  for (const sending of [true,false]) for (const autoplay of [true,false]) {
    const r = reviewer({sending,autoplay});
    r.ui.takeNext();
    r.ui.replay();
    r.ui.replay();
    await flush();
    assert.deepEqual(r.clips,[]);
    if (sending) r.confirm();
    assert.deepEqual(r.takes,[2]);
    await r.ack();
    assert.deepEqual(r.clips,['2?version=1&context=1']);
  }
});

test('a failed or interrupted take or a box without audio never replays the previous box', async () => {
  for (const scenario of ['failed','disconnected','silent']) {
    const r = reviewer({audio:scenario!=='silent'});
    r.ui.takeNext();
    r.ui.replay();
    await flush();
    if (scenario==='disconnected') r.ui.disconnect();
    await r.ack(scenario!=='failed');
    assert.deepEqual(r.clips,[]);
  }
});
