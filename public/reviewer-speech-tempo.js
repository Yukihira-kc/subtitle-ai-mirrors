// WSOLA for speech at 1.5x. Copy samples at their original rate and overlap
// similar waveform cycles. Keep the unfinished overlap across HTTP ranges.
class ReviewerSpeechTempo {
  constructor(rate) {
    this.hop = Math.max(2,Math.round(rate * .020));
    this.search = Math.round(rate * .012);
    this.stride = Math.max(1,Math.round(rate / 4000));
    this.pending = new Float32Array(0);
    this.base = 0;
    this.written = 0;
    this.previous = 0;
  }

  // Use the same absolute input/output positions regardless of network chunking.
  push(input, final) {
    const data = new Float32Array(this.pending.length + input.length);
    data.set(this.pending);
    data.set(input,this.pending.length);
    const {hop,search,base} = this;
    const end = base + data.length;
    const target = Math.round(end / 1.5);
    const output = new Float32Array(Math.max(0,target - this.written));
    let used = 0;
    while (this.written < target) {
      const remaining = target - this.written;
      const predicted = Math.round(this.written * 1.5);
      // A partial download is allowed to end anywhere. Retain enough of it
      // to anchor the last two hops, even if the next call just signals EOF.
      if (!final && (remaining <= 2 * hop || predicted + search + 2 * hop > end)) break;
      const last = final && remaining <= 2 * hop;
      const count = last ? remaining : hop;
      const reference = this.written ? this.previous + hop - base : 0;
      const blend = last ? Math.floor(count / 2) : this.written ? hop : 0;
      let start;
      if (last) start = data.length - count;
      else if (!this.written) start = 0;
      else start = this.match(data, reference, predicted - base);
      // Linear overlap has unity gain for identical signals. At EOF it
      // resolves into the actual tail, including the final input sample.
      for (let i = 0; i < blend; i++) {
        const weight = i / blend;
        output[used+i] = data[reference+i] * (1-weight) + data[start+i] * weight;
      }
      output.set(data.subarray(start+blend,start+count),used+blend);
      this.previous = base + start;
      this.written += count;
      used += count;
    }
    if (!final) {
      const keep = this.written ? Math.min(this.previous+hop,Math.round(this.written*1.5)-search) : 0;
      this.base = Math.max(base,keep);
      this.pending = data.slice(this.base-base);
    }
    return output.subarray(0,used);
  }

  match(data, reference, predicted) {
    const {hop,search,stride} = this;
    const first = Math.max(0,reference-Math.floor(hop/2),predicted-search);
    const last = Math.min(data.length-2*hop,predicted+search);
    // Start at the expected advance so flat/quiet passages stay on time.
    let best = Math.max(first,Math.min(last,predicted)), bestScore = -Infinity;
    for (let pos=first; pos<=last; pos++) {
      let dot=0, energy=0;
      for (let i=0; i<hop; i+=stride) {
        const sample=data[pos+i];
        dot+=data[reference+i]*sample;
        energy+=sample*sample;
      }
      // Reference energy is constant for all candidates.
      const score=energy>1e-10 ? dot/Math.sqrt(energy) : 0;
      if (score>bestScore || (score===bestScore && Math.abs(pos-predicted)<Math.abs(best-predicted))) {
        best=pos;
        bestScore=score;
      }
    }
    return best;
  }
}

if (typeof module !== 'undefined') module.exports = ReviewerSpeechTempo;
