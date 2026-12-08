'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const ReviewerSilence = require('../public/reviewer-silence');

const rate = 16000;
const keep = 3200;
const quietest = 1 / 32768;
const zeros = length => new Float32Array(length);
function join(parts) {
  const result = zeros(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

test('a one-sample signal before two silent seconds plays immediately, then speech follows 200 ms later', () => {
  const playback = new ReviewerSilence(rate);
  const edge = Float32Array.of(-quietest);
  assert.deepEqual(playback.push(edge), edge);
  assert.deepEqual(playback.push(zeros(2 * rate)), zeros(keep));
  const speech = Float32Array.of(quietest, -0.5, 0.25);
  assert.deepEqual(playback.push(speech, true), speech);
});

test('short periods, even those separated by just one low signal, are preserved sample for sample', () => {
  const playback = new ReviewerSilence(rate);
  const tiny = Float32Array.of(quietest);
  const expected = join([zeros(rate - 1), tiny, zeros(rate - 1)]);
  const output = join([playback.push(expected.subarray(0, rate - 1)),
    playback.push(expected.subarray(rate - 1)), playback.push(zeros(0), true)]);
  assert.deepEqual(output, expected);
});

test('an integer WAV retains its PCM16 samples and type, including an empty final input', () => {
  const playback = new ReviewerSilence(rate);
  const pcm = new Int16Array(rate + 2);
  pcm[0] = 1;
  pcm[pcm.length - 1] = -32768;
  const expected = new Int16Array(keep + 2);
  expected[0] = 1;
  expected[expected.length - 1] = -32768;
  assert.deepEqual(playback.push(pcm), expected);
  assert.deepEqual(playback.push(new Int16Array(0), true), new Int16Array(0));
});

test('leading, internal and final zero runs use the exact one-second threshold across chunks and at EOF', () => {
  const lowNoise = Float32Array.from({length: rate + 17}, (_, i) => i % 2 ? quietest : -quietest);
  const word = Float32Array.of(0.4, -0.7, quietest);
  const input = join([zeros(rate), lowNoise, zeros(rate + 1), word, zeros(3 * rate)]);
  const expected = join([zeros(keep), lowNoise, zeros(keep), word, zeros(keep)]);
  for (const chunkSize of [317, keep, rate - 1, rate, 32768, input.length]) {
    const playback = new ReviewerSilence(rate);
    const parts = [];
    for (let offset = 0; offset < input.length; offset += chunkSize) {
      const end = Math.min(input.length, offset + chunkSize);
      parts.push(playback.push(input.subarray(offset, end), end === input.length));
    }
    assert.deepEqual(join(parts), expected);
  }
});
