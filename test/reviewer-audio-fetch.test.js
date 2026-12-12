'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fetchAudio = require('../public/reviewer-audio-fetch');

const url = 'https://local.invalid/clips/1?version=1&context=1';
const first = {first:0,last:65579,context:true};
const second = {first:65580,last:131115,context:true,length:65588};
const options = () => ({headers:{Authorization:'Bearer fixture'},signal:new AbortController().signal});
const part = (data,range) => new Response(data,{status:206,headers:{'Content-Range':'bytes '+range}});

test('a network error and a 503 retry precisely the missing range, preserving authentication and length',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async (endpoint,{headers})=>{
    calls.push({endpoint,headers});
    if (calls.length===1) throw new TypeError('Offline');
    if (calls.length===2) return new Response(null,{status:503});
    return part(new Uint8Array(8),'65580-65587/65588');
  });
  const result=await fetchAudio(url,options(),second);
  assert.equal(result.length,65588);
  assert.equal(result.bytes.byteLength,8);
  assert.deepEqual(calls,Array(3).fill({endpoint:url+'&length=65588',
    headers:{Authorization:'Bearer fixture',Range:'bytes=65580-131115'}}));
});

test('an interrupted first body freezes the original F2 window before retrying',async t=>{
  const urls=[];
  t.mock.method(globalThis,'fetch',async endpoint=>{
    urls.push(endpoint);
    return part(new Uint8Array(urls.length===1 ? 46 : 56),'0-55/56');
  });
  assert.equal((await fetchAudio(url,options(),first)).bytes.byteLength,56);
  assert.deepEqual(urls,[url,url+'&length=56']);
});

test('an expired credential or a different WAV never triggers another read',async t=>{
  const mock=t.mock.method(globalThis,'fetch',async ()=>new Response(null,{status:403}));
  await assert.rejects(fetchAudio(url,options(),first));
  assert.equal(mock.mock.callCount(),1);
  mock.mock.mockImplementation(async ()=>part(new Uint8Array(6),'65580-65585/65586'));
  await assert.rejects(fetchAudio(url,options(),second));
  assert.equal(mock.mock.callCount(),2);
});

test('after two retries the reader stops, and a user stop cancels retries',async t=>{
  const mock=t.mock.method(globalThis,'fetch',async ()=>new Response(null,{status:503}));
  await assert.rejects(fetchAudio(url,options(),second));
  assert.equal(mock.mock.callCount(),3);
  const controller=new AbortController();
  mock.mock.mockImplementation(async ()=>{
    controller.abort();
    throw new TypeError('Stopped');
  });
  await assert.rejects(fetchAudio(url,{signal:controller.signal},first));
  assert.equal(mock.mock.callCount(),4);
});
