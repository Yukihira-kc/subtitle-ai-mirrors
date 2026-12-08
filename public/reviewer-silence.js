'use strict';

// Shorten only exact digital silence in the reviewer's normal playback.
// The first 200 ms of a zero run can play immediately in either outcome.
class ReviewerSilence {
  constructor(sampleRate) {
    this.threshold = sampleRate;
    this.keep = Math.round(sampleRate * 0.2);
    this.zeros = 0;
  }

  // A short run may cross a download boundary. Only its length needs saving.
  get deferred() {
    return this.zeros < this.threshold ? Math.max(0, this.zeros - this.keep) : 0;
  }

  push(input, final = false) {
    const output = new input.constructor(input.length + this.deferred);
    let written = 0;
    for (const sample of input) {
      if (sample === 0) {
        if (this.zeros < this.keep) written++;
        if (this.zeros < this.threshold) this.zeros++;
      } else {
        written += this.deferred;
        this.zeros = 0;
        output[written++] = sample;
      }
    }
    if (final) {
      written += this.deferred;
      this.zeros = 0;
    }
    return output.subarray(0, written);
  }
}

if (typeof module !== 'undefined') module.exports = ReviewerSilence;
