'use strict';

const AzureEarlyFinalization = (() => {
  const ticksPerSecond = 10000000;
  const preferredEnding = /(?:[。！？.!?]|でした|です|ました|ます|ません|ですが|ですので|ますので|ということで)$/u;
  const trailingQuotes = /[」』）】〉》｣”’)"'\]]+$/u;

  function candidateText(result) {
    if (typeof result?.text !== 'string') return '';
    const text = result.text.trim().replace(trailingQuotes, '').trimEnd();
    const spoken = text.replace(/[\p{P}\s]/gu, '');
    const length = Array.from(spoken).length;
    if (length < 10) return '';
    if (length < 25 && !preferredEnding.test(text)) return '';
    return spoken;
  }

  function endSample(result, rate) {
    const start = result?.offset;
    const duration = result?.duration;
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(duration) || duration <= 0) return null;
    return Math.round((start + duration) * rate / ticksPerSecond);
  }

  function create(stream, rate = 16000, clock = () => performance.now()) {
    let unavailable = typeof stream?.commit !== 'function' || !Number.isFinite(rate) || rate <= 0;
    let failures = 0, pending = null, lastAttempt = null;
    let latestEnd = -1, finalizedEnd = -1;
    const maxLead = Math.floor(rate * 0.6);
    const retryAdvance = Math.ceil(rate * 0.25);

    function failed() {
      pending = null;
      failures++;
      if (failures >= 2) unavailable = true;
    }

    function observe(result, sentSamples) {
      if (unavailable) return false;
      const now = clock();
      if (pending && now - pending.at >= 2000) failed();
      const end = endSample(result, rate);
      if (unavailable || typeof result?.text !== 'string' || !result.text.trim() ||
          end === null || end <= finalizedEnd || end < latestEnd ||
          !Number.isSafeInteger(sentSamples) || sentSamples < end) return false;
      latestEnd = end;
      if (pending || sentSamples - end > maxLead) return false;
      const text = candidateText(result);
      if (!text) return false;
      if (lastAttempt) {
        if (end <= lastAttempt.end || sentSamples <= lastAttempt.written) return false;
        if (failures && (end - lastAttempt.end < retryAdvance || sentSamples - lastAttempt.written < retryAdvance)) return false;
        const start = Math.round(result.offset * rate / ticksPerSecond);
        if (start < lastAttempt.end && lastAttempt.text.startsWith(text)) return false;
      }
      // A commit is anchored to the audio already written, which can extend
      // past the partial text. This hint never chooses a desk/WAV boundary.
      lastAttempt = {text, end, written: sentSamples};
      let token;
      try { token = stream.commit(); } catch { failed(); return false; }
      if (!Number.isSafeInteger(token) || token <= 0) { failed(); return false; }
      pending = {token, at: now};
      return true;
    }

    function resolve(result) {
      const end = endSample(result, rate);
      if (end !== null) finalizedEnd = Math.max(finalizedEnd, end);
      if (!pending || result?.commitToken !== pending.token) return false;
      // A matching NoMatch or empty result also acknowledges the request.
      finalizedEnd = Math.max(finalizedEnd, lastAttempt.written);
      pending = null;
      failures = 0;
      return true;
    }

    return {observe, resolve, get state() { return unavailable ? 'unavailable' : pending ? 'pending' : 'idle'; }};
  }

  return {create};
})();

if (typeof module !== 'undefined' && module.exports) module.exports = AzureEarlyFinalization;
if (typeof window !== 'undefined') window.AzureEarlyFinalization = AzureEarlyFinalization;
