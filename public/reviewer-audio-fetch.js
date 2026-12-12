'use strict';

// Retry only the missing part. Decode and enqueue audio after a complete,
// validated response, never once per attempt.
async function fetchReviewAudio(url, options, range) {
  const {signal} = options;
  const headers = {...options.headers};
  let length = range?.length;
  if (range) headers.Range = 'bytes='+range.first+'-'+range.last;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const endpoint = range?.context && length !== undefined ? url+'&length='+length : url;
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal.addEventListener('abort',stop,{once:true});
    const timer = setTimeout(stop,range ? 4000 : 30000);
    let retryable = true;
    try {
      const response = await fetch(endpoint,{...options,headers,signal:controller.signal});
      if (response.status !== (range ? 206 : 200)) {
        retryable = response.status === 408 || response.status >= 500;
        response.body?.cancel().catch(()=>{});
        throw new Error('Audio unavailable');
      }
      if (!range) return await response.blob();
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') || '');
      const total = Number(match?.[3]);
      if (!Number.isSafeInteger(total) || total <= 44 || total%2 ||
          (length !== undefined && total !== length) || Number(match[1]) !== range.first ||
          Number(match[2]) !== Math.min(range.last,total-1) || range.first >= total) {
        retryable = false;
        response.body?.cancel().catch(()=>{});
        throw new Error('Unexpected clip range');
      }
      // Pin a growing F2 window even if the body is interrupted after headers.
      length = total;
      const bytes = new DataView(await response.arrayBuffer());
      if (bytes.byteLength !== Number(match[2])-range.first+1) throw new Error('Incomplete recording');
      return {length,bytes};
    } catch (error) {
      if (signal.aborted || !retryable || attempt >= 2) throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort',stop);
    }
    await new Promise(resolve=>setTimeout(resolve,attempt ? 180 : 60));
  }
}

if (typeof module !== 'undefined') module.exports = fetchReviewAudio;
