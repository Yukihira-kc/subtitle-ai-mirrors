'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {create} = require('../public/azure-early-finalization');

const longText = 'い'.repeat(25);
const ended = 'あ'.repeat(13) + 'です';
const rate = 16000;
const frames = ms => Math.round(ms * rate / 1000);
const partial = (text, endMs, startMs = 0) => ({
  text, offset: startMs * 10000, duration: (endMs - startMs) * 10000
});
function session(outcomes = []) {
  let now = 0, calls = 0;
  const control = create({commit() {
    const outcome = outcomes[calls++];
    if (outcome instanceof Error) throw outcome;
    return outcome ?? calls;
  }}, rate, () => now);
  return {control, get calls() { return calls; }, time(value) { now = value; },
    see(text, end, lead = 0, start = 0) {
      return control.observe(partial(text, end, start), frames(end + lead));
    }};
}

test('waits for 15 Unicode characters and a current ending, or 25 characters', () => {
  const a = session();
  assert.equal(a.see('𠮷'.repeat(12) + ' 、「です。」', 1000), false);
  assert.equal(a.see('𠮷'.repeat(13) + ' 、「です。」', 1000), true);
  const b = session();
  assert.equal(b.see('あ'.repeat(15) + '。まだ続く', 1000), false);
  assert.equal(b.see('あ'.repeat(24), 1100), false);
  assert.equal(b.see(longText, 1200), true);
});

test('accepts a 600ms lead and ignores impossible, stale, or empty timing', () => {
  const a = session();
  assert.equal(a.see('', 9000), false);
  assert.equal(a.see(ended, 8000, -1), false);
  assert.equal(a.control.observe({text: ended, offset: 0}, frames(10000)), false);
  assert.equal(a.see(ended, 2000, 601), false);
  assert.equal(a.see(ended, 1980, 300), false);
  assert.equal(a.see(ended, 2010, 600), true);
  assert.equal(a.calls, 1);
});

test('only an exact positive acknowledgment clears an outstanding hint, including NoMatch', () => {
  const a = session([74, 83]);
  assert.equal(a.see(ended, 1100, 200), true);
  assert.equal(a.control.state, 'pending');
  assert.equal(a.see(longText, 1600), false);
  assert.equal(a.control.resolve({...partial('自然確定', 1170), commitToken: 0}), false);
  assert.equal(a.control.resolve({commitToken: 112}), false);
  assert.equal(a.control.state, 'pending');
  assert.equal(a.control.resolve({text: '', reason: 'NoMatch', commitToken: 74}), true);
  assert.equal(a.control.state, 'idle');
  assert.equal(a.see(longText, 6000, 0, 1500), true);
  assert.equal(a.control.resolve({text: '', commitToken: 74}), false);
  assert.equal(a.control.state, 'pending');
});

test('skips older or repeated hypotheses and requires new audio on retry', () => {
  const a = session([0,92]);
  assert.equal(a.see(ended, 3500, 0), false);
  assert.equal(a.see(ended, 3800, 0), false);
  assert.equal(a.see(ended + '。', 3900), false);
  assert.equal(a.see(longText, 3700), false);
  assert.equal(a.calls, 1);
  assert.equal(a.see(longText, 3820, 400), false);
  assert.equal(a.see(longText, 3950, 0), true);
  assert.equal(a.calls, 2);
  const b = session([0, 1]);
  assert.equal(b.see(ended, 2000, 600), false);
  assert.equal(b.see(longText, 2400, 240), false);
  assert.equal(b.see(longText, 2500, 350), true);
});

test('retires two missed requests without making the desk or later final results wait', () => {
  const a = session();
  assert.equal(a.see(ended, 2000), true);
  a.time(1999);
  assert.equal(a.see(longText, 2300), false);
  a.time(2000);
  assert.equal(a.see(longText, 2400), true);
  assert.equal(a.control.resolve({commitToken: 1}), false);
  assert.equal(a.control.state, 'pending');
  a.time(4000);
  assert.equal(a.see(ended + '。', 2900), false);
  assert.equal(a.control.state, 'unavailable');
  assert.equal(a.control.resolve({...partial('自然確定', 3100),commitToken: 0}), false);
  assert.equal(a.calls, 2);
});

test('two synchronous failures disable hints, and acknowledgment resets the failure count', () => {
  const a = session([new Error('commit unavailable'), 0]);
  assert.equal(a.see(ended, 2000), false);
  assert.equal(a.see(longText, 2600), false);
  assert.equal(a.control.state, 'unavailable');
  const b = session([0, 16, 0, 18]);
  assert.equal(b.see(ended, 2000), false);
  assert.equal(b.see(longText, 2700), true);
  assert.equal(b.control.resolve({commitToken: 16}), true);
  assert.equal(b.see(ended, 5600, 0, 2900), false);
  assert.equal(b.control.state, 'idle');
  assert.equal(b.see(longText, 5950, 0, 2900), true);
  assert.equal(create({}).state, 'unavailable');
});

test('natural finals close earlier audio without consuming a token', () => {
  const a = session();
  a.control.resolve(partial('自然確定', 2000));
  assert.equal(a.see(ended, 1980), false);
  assert.equal(a.see(ended, 2000), false);
  assert.equal(a.see(ended, 5000, 0, 2050), true);
});
