'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const DeskLeadingSilence = require('../public/desk-leading-silence');

const rate = 16000;
function analyse(pcm, blockSize = 4096) {
  const detector = new DeskLeadingSilence();
  for (let i = 0; i < pcm.length; i += blockSize) detector.append(pcm.subarray(i, i + blockSize));
  return detector;
}
function tone(i, hz, amplitude) {
  return Math.round(amplitude * Math.sin((i + 1) * hz * 2 * Math.PI / rate));
}
function noise(seed) {
  return () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  };
}

test('the 16,000 sample cut-off is exact even away from a frame boundary', () => {
  for (const gap of [15999, 16000]) {
    const first = 17, onset = first + gap, boxStart = first + 9600;
    const pcm = Int16Array.from({length: onset + 4000}, (_, i) =>
      i < first || i >= onset ? (i % 2 ? 800 : -800) : 0);
    const detector = analyse(pcm, 257);
    assert.deepEqual(detector.range(boxStart, pcm.length), {
      playStart: gap === 16000 ? onset : boxStart, silenceOnly: false});
    assert.deepEqual(detector.range(first, first + 9600), {playStart: first, silenceOnly: false});
  }
});

test('even one quiet consonant sample at the front is retained before a long pause', () => {
  const pcm = new Int16Array(3 * rate);
  const start = 730;
  pcm[start] = 3;
  pcm[2 * rate] = 400;
  const d = analyse(pcm);
  assert.deepEqual(d.range(start, pcm.length), {playStart: start, silenceOnly: false});
});

test('zero-audio boxes and short or all-silent boxes have an explicit conservative result', () => {
  const d = analyse(new Int16Array(2 * rate));
  assert.deepEqual(d.range(1000, 1000), {playStart: 1000, silenceOnly: false});
  assert.deepEqual(d.range(0, rate - 1), {playStart: 0, silenceOnly: false});
  assert.deepEqual(d.range(0, rate), {playStart: 0, silenceOnly: true});
  assert.deepEqual(d.range(rate - 12, rate + 20), {playStart: rate - 12, silenceOnly: true});
  assert.throws(() => d.range(3, 2), RangeError);
  assert.throws(() => d.range(0, 2 * rate + 1), RangeError);
});

test('a steady fan can be skipped without swallowing a soft onset in the same fan', () => {
  const onset = 2 * rate + 93;
  const pcm = Int16Array.from({length: 3 * rate}, (_, i) =>
    tone(i, 50, 320) + (i < onset ? 0 : i % 2 ? 7 : -7));
  const d = analyse(pcm);
  const result = d.range(8000, pcm.length);
  assert.equal(result.silenceOnly, false);
  assert.ok(result.playStart <= onset);
  assert.ok(result.playStart > onset - 0.23 * rate, String(result.playStart));
  assert.deepEqual(d.range(0, rate), {playStart: 0, silenceOnly: true});
  assert.deepEqual(d.range(onset, pcm.length), {playStart: onset, silenceOnly: false});
});

test('diffuse air noise stays audible when a brief earlier word may be masked', () => {
  const onset = 2 * rate, rand = noise(7);
  let first = 0, second = 0;
  const pcm = Int16Array.from({length: 3 * rate}, (_, i) => {
    first += 0.3 * (rand() * 900 - first);
    second += 0.3 * (first - second);
    return second + (i < 1280 ? tone(i, 450, 18) : 0) + (i >= onset ? tone(i, 1800, 800) : 0);
  });
  const {playStart, silenceOnly} = analyse(pcm).range(0, pcm.length);
  assert.equal(silenceOnly, false);
  assert.equal(playStart, 0);
});

test('a faint tone masked by diffuse noise keeps its whole box for review', () => {
  const onset = 2 * rate, rand = noise(7);
  let first = 0, second = 0;
  const pcm = Int16Array.from({length: 3 * rate}, (_, i) => {
    first += 0.3 * (rand() * 900 - first);
    second += 0.3 * (first - second);
    return second + (i >= onset ? tone(i, 1800, 90) : 0);
  });
  assert.deepEqual(analyse(pcm).range(0, pcm.length), {playStart:0, silenceOnly:false});
});

test('soft sustained voiced frequencies and unrecognised, changing background stay audible', () => {
  for (const hz of [110, 180]) {
    const pcm = Int16Array.from({length: 2 * rate}, (_, i) => tone(i, hz, 90));
    assert.deepEqual(analyse(pcm).range(0, pcm.length), {playStart: 0, silenceOnly: false});
  }
  const rand = noise(8);
  const pcm = Int16Array.from({length: 2 * rate}, () => Math.round(rand() * 20));
  assert.deepEqual(analyse(pcm).range(0, pcm.length), {playStart: 0, silenceOnly: false});
});

test('later samples do not change a frozen range or supply its missing onset', () => {
  const pcm = Int16Array.from({length: 2 * rate}, (_, i) => tone(i, 60, 300));
  const d = new DeskLeadingSilence();
  const end = 23013;
  d.append(pcm.subarray(0, end));
  const result = d.range(0, end);
  assert.equal(result.playStart, 0);
  d.append(pcm.subarray(end));
  assert.deepEqual(d.range(0, end), result);
  d.append(new Int16Array(rate).fill(8000));
  assert.deepEqual(d.range(0, end), result);
  assert.deepEqual(analyse(pcm, 37).range(0, pcm.length), analyse(pcm).range(0, pcm.length));
});

test('nonzero hum containing a soft coherent sound is not certified as an all-silent box', () => {
  // Each frame is low in level and varies little. The mixture is not pure mains.
  const pcm = Int16Array.from({length: 2 * rate}, (_, i) =>
    tone(i, 60, 380) + tone(i, 115, 18));
  assert.deepEqual(analyse(pcm).range(0, pcm.length), {playStart: 0, silenceOnly: false});
});

test('a faint fragment inside a verified motor hum still belongs to the box before a later break', () => {
  const start = rate + 73, resume = 4 * rate;
  const pcm = Int16Array.from({length: 5 * rate}, (_, i) =>
    tone(i, 50, 640) + (i >= start && i < start + 1200 ? tone(i, 760, 6) : 0) +
    (i >= resume ? tone(i, 150, 550) : 0));
  assert.deepEqual(analyse(pcm).range(start, pcm.length), {playStart: start, silenceOnly: false});
});
