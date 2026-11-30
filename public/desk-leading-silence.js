'use strict';

// All positions are sample offsets in one continuous 16 kHz recording. The
// caller keeps the PCM; this index stores only long, verified quiet intervals.
const DeskLeadingSilence = (() => {
  const sampleRate = 16000;
  const frameSize = 320;
  const onsetGuard = 3200; // Keep 200 ms around the end of a mechanical hum.

  function containing(runs, start) {
    let low = 0, high = runs.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (runs[mid].start <= start) low = mid + 1;
      else high = mid;
    }
    const run = runs[low - 1];
    return run && start < run.end ? run : null;
  }

  // A sample's level relative to the ventilation noise cannot prove that it
  // contains no speech. A quiet consonant over diffuse air hiss would sound
  // like that hiss, so leave those recordings intact. Recognise stationary
  // DC / near-deterministic 50 or 60 Hz hum using its waveform as evidence.
  const lag = 40;
  const coefficients = [50, 60].map(hz => 2 * Math.cos(2 * Math.PI * hz * lag / sampleRate));
  function roomProfile(frame) {
    let sum = 0, squares = 0, differences = 0;
    let min = frame[0], max = min;
    for (let i = 0; i < frameSize; i++) {
      const sample = frame[i];
      sum += sample;
      squares += sample * sample;
      if (sample < min) min = sample;
      if (sample > max) max = sample;
      if (i) differences += (sample - frame[i - 1]) ** 2;
    }
    const mean = sum / frameSize;
    if (Math.abs(mean) > 2000) return null;
    if (min === max) return {kind: 'flat', rms: 0, mean};
    const power = Math.max(0, squares / frameSize - mean * mean);
    const rms = Math.sqrt(power);
    if (rms < 8 || rms > 1300 || differences / (frameSize - 1) > 0.034 ** 2 * power) return null;
    for (const coefficient of coefficients) {
      // For a sinusoid (including a DC offset) this residual is constant.
      // Four integer levels allow rounding of the original 16-bit samples.
      let lowest = Infinity, highest = -Infinity;
      for (let i = 2 * lag; i < frameSize; i++) {
        const residual = frame[i] - coefficient * frame[i - lag] + frame[i - 2 * lag];
        lowest = Math.min(lowest, residual);
        highest = Math.max(highest, residual);
        if (highest - lowest > 4) break;
      }
      if (highest - lowest <= 4) return {kind: coefficient, rms, mean};
    }
    return null;
  }

  function similar(first, next) {
    if (first.kind !== next.kind) return false;
    if (first.kind === 'flat') return first.mean === next.mean;
    return next.rms >= first.rms / 1.30 && next.rms <= first.rms * 1.30 &&
      Math.abs(next.mean - first.mean) <= Math.max(6, first.rms * 0.8);
  }

  return class DeskLeadingSilence {
    constructor() {
      this.length = 0;
      this.zeros = [];
      this.rooms = [];
      this.zeroStart = 0;
      this.zeroOpen = null;
      this.roomStart = 0;
      this.roomOpen = null;
      this.profile = null;
      this.frame = new Int16Array(frameSize);
      this.frameOffset = 0;
    }

    append(samples) {
      for (let i = 0; i < samples.length; i++) {
        const pos = this.length + i;
        if (samples[i] !== 0) {
          if (this.zeroOpen) this.zeroOpen.end = pos;
          this.zeroOpen = null;
          this.zeroStart = pos + 1;
        } else if (!this.zeroOpen && pos + 1 - this.zeroStart === sampleRate) {
          this.zeroOpen = {start: this.zeroStart, end: pos + 1};
          this.zeros.push(this.zeroOpen);
        }
        this.frame[this.frameOffset++] = samples[i];
        if (this.frameOffset === frameSize) {
          this.frameOffset = 0;
          this.completeFrame(pos + 1);
        }
      }
      this.length += samples.length;
      if (this.zeroOpen) this.zeroOpen.end = this.length;
    }

    completeFrame(end) {
      const current = roomProfile(this.frame);
      if (!current || !this.profile || !similar(this.profile, current)) {
        this.roomStart = end - frameSize;
        this.roomOpen = null;
        this.profile = current;
      }
      if (!current || end - this.roomStart < sampleRate) return;
      if (!this.roomOpen) {
        this.roomOpen = {start: this.roomStart, end};
        this.rooms.push(this.roomOpen);
      } else this.roomOpen.end = end;
    }

    range(start, end) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || end < start || end > this.length) {
        throw new RangeError('音声区間が録音の範囲外です。');
      }
      const full = {playStart: start, silenceOnly: false};
      if (start === end) return full;
      const zero = containing(this.zeros, start);
      const room = containing(this.rooms, start);
      let playStart = start;
      for (const [run, exact] of [[zero, true], [room, false]]) {
        if (!run) continue;
        // Evaluate physical silence at single-sample precision. The hum
        // classifier uses complete frames, none of which may extend past this
        // box when qualifying its onset / its entire interval as silent.
        const observedEnd = exact ? end : end - end % frameSize;
        const quietEnd = Math.min(run.end, observedEnd);
        if (quietEnd - run.start < sampleRate || quietEnd <= start) continue;
        if (quietEnd === end) return {playStart: start, silenceOnly: true};
        if (!exact && run.end + frameSize > end) continue;
        playStart = Math.max(playStart, quietEnd - (exact ? 0 : onsetGuard));
      }
      return {playStart, silenceOnly: false};
    }
  };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = DeskLeadingSilence;
else globalThis.DeskLeadingSilence = DeskLeadingSilence;
