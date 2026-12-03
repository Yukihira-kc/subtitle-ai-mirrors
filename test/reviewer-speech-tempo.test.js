'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const ReviewerSpeechTempo = require('../public/reviewer-speech-tempo');

const rate = 16000;
function tone(hz, seconds) {
  return Float32Array.from({length:Math.round(rate*seconds)},(_,i)=>.7*Math.sin(2*Math.PI*hz*i/rate));
}
function frequency(samples,start,end) {
  const rises=[];
  for(let i=start+1;i<end;i++)if(samples[i-1]<=0 && samples[i]>0)rises.push(i);
  return (rises.length-1)*rate/(rises.at(-1)-rises[0]);
}
function streamed(samples,size) {
  const tempo = new ReviewerSpeechTempo(rate);
  const result=new Float32Array(Math.round(samples.length/1.5));
  let used=0;
  for(let start=0;start<samples.length;start+=size){
    const block=tempo.push(samples.subarray(start,start+size),start+size>=samples.length);
    result.set(block,used);
    used+=block.length;
  }
  assert.equal(used,result.length);
  return result;
}

test('1.5倍の音声は長さを縮め、低い声・高い声の基本周波数を保つ',()=>{
  for(const hz of [83,147,241,357]){
    const input=tone(hz,1.67);
    const output=streamed(input,8192);
    assert.equal(output.length,Math.round(input.length/1.5));
    assert.ok(Math.abs(frequency(output,1600,output.length-1600)-hz)<1);
    assert.equal(output[0],input[0]);
    assert.equal(output.at(-1),input.at(-1));
  }
});

test('HTTP境界の前後を同一の波形で再生し、最後の短い語尾を保つ',()=>{
  const input=tone(147,4.31);
  input.set(tone(327,.07),input.length-Math.round(rate*.07));
  const expected=streamed(input,input.length);
  for(const size of [173,320,801,32768]){
    const result=streamed(input,size);
    assert.deepEqual(result,expected);
    // The final 20 ms are part of the original 327 Hz ending.
    assert.ok(Math.abs(frequency(result,result.length-320,result.length)-327)<3);
  }
});

test('短い音と無音の箱でも末尾を失わず再生が完了する',()=>{
  for(const length of [1,2,5,40,320,601,1000,16000]){
    const samples=new Float32Array(length);
    samples[length-1]=.5;
    const result=streamed(samples,157);
    assert.equal(result.at(-1),.5);
    assert.ok(result.every(Number.isFinite));
  }
});
