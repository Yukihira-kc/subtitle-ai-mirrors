// The monitor shows box history. Only reviewItem feeds the editable draft.
window.ReviewerBoxes = {
  create(connection, actions) {
    const get = id => document.getElementById(id);
    const list = get('ai-review-list');
    const empty = get('ai-review-empty');
    const title = get('monitor-title');
    const help = get('editor-help');
    const editor = get('edit');
    const standardHelp = help.textContent;
    const standardPlaceholder = editor.dataset.placeholder;
    const cards = new Map();
    const workingLabel = document.createElement('strong');
    workingLabel.className = 'ai-working-label';
    workingLabel.textContent = '作業中';
    const labels = {
      'awaiting-audio':'音声待ち', queued:'校正待ち', processing:'校正中',
      retrying:'自動再試行中', ready:'校正済み', 'audio-only':'音声のみ',
    };
    let enabled = false, lastId = null, taking = null;
    let tailSpace = 0, alignedScroll = null;
    const takeButton = get('ai-take');
    const replayButton = get('ai-replay');
    const acquired = get('ai-acquired');
    const autoplay = get('ai-auto-play');
    const autoplayKey = connection.storageKey('reviewer-autoplay-on-take');
    autoplay.checked = true;
    try { autoplay.checked = localStorage.getItem(autoplayKey)!=='false'; } catch (_) {}
    autoplay.onchange = () => {
      try { localStorage.setItem(autoplayKey,String(autoplay.checked)); } catch (_) {}
    };
    let context, active = null;

    function stopAudio() {
      const previous = active;
      if (!previous) return;
      active = null;
      previous.controller.abort();
      for (const source of previous.sources) {
        source.stop();
        source.disconnect();
      }
      previous.button.textContent = previous.label;
      previous.button.setAttribute('aria-pressed','false');
    }

    function openOutput() {
      context ||= new AudioContext({latencyHint:'interactive'});
      return context.resume();
    }

    function startBuffer(current, buffer, when) {
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      current.sources.add(source);
      const ended = new Promise(resolve => {
        source.onended = () => {
          source.disconnect();
          current.sources.delete(source);
          resolve();
        };
      });
      source.start(when);
      current.button.textContent = '再生停止';
      return ended;
    }

    // Stream bounded pieces of the canonical mono PCM16 WAV through Web Audio.
    // Large originals start playing after the first request, while keeping
    // the room bearer in the header for every request (including on Firefox).
    async function playRecording(url, options, current) {
      let position = 0, length, nextStart = 0;
      const chunkBytes = 64 * 1024;
      const scheduled = [];
      const silence = current.tempo ? new ReviewerSilence(16000) : null;
      function schedule(channel, final) {
        if (current.tempo) channel = current.tempo.push(silence.push(channel,final),final);
        if (!channel.length) return;
        const buffer = context.createBuffer(1,channel.length,16000);
        buffer.copyToChannel(channel,0);
        const start = Math.max(context.currentTime,nextStart);
        scheduled.push(startBuffer(current,buffer,start));
        nextStart = start+buffer.duration;
      }
      do {
        const headerBytes = position === 0 ? 44 : 0;
        const until = position + chunkBytes + headerBytes - 1;
        let part;
        try {
          part = await fetchReviewAudio(url,options,{
            first:position,last:until,length,context:current.withContext
          });
        } catch (error) {
          if (active !== current) return;
          // Even after retries fail, let the already received audio finish.
          if (position && current.tempo) schedule(new Float32Array(0),true);
          await Promise.all(scheduled);
          throw error;
        }
        if (active !== current) return;
        length = part.length;
        const bytes = part.bytes;
        const samples = (bytes.byteLength-headerBytes)/2;
        const channel = new Float32Array(samples);
        for (let i=0;i<samples;i++) channel[i] = bytes.getInt16(headerBytes+2*i,true)/32768;
        position += bytes.byteLength;
        schedule(channel,position === length);
        if (scheduled.length >= 3) await scheduled.shift();
        if (active !== current) return;
      } while (position < length);
      await Promise.all(scheduled);
    }

    async function shortenLegacyWav(blob) {
      const bytes = await blob.arrayBuffer();
      if (bytes.byteLength < 44 || bytes.byteLength % 2) return blob;
      const header = new DataView(bytes,0,44);
      const tag = offset => String.fromCharCode(...new Uint8Array(bytes,offset,4));
      // Only the canonical mono PCM16 format written by the two desk recorders.
      if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE' || tag(12) !== 'fmt ' || tag(36) !== 'data' ||
          header.getUint32(16,true) !== 16 || header.getUint16(20,true) !== 1 ||
          header.getUint16(22,true) !== 1 || header.getUint16(34,true) !== 16 ||
          header.getUint32(40,true) !== bytes.byteLength-44) return blob;
      const rate = header.getUint32(24,true);
      const samples = new Int16Array(bytes,44);
      if (rate < 8000 || rate > 192000 || samples.length < rate) return blob;
      const shortened = new ReviewerSilence(rate).push(samples,true);
      if (shortened.length === samples.length) return blob;
      header.setUint32(4,36+shortened.byteLength,true);
      header.setUint32(40,shortened.byteLength,true);
      return new Blob([header,shortened],{type:'audio/wav'});
    }

    // A legacy clip is downloaded once. Firefox preserves pitch natively.
    async function playLegacy(blob,current,fast) {
      if (fast && active === current) blob = await shortenLegacyWav(blob);
      if (active !== current) return;
      const url = URL.createObjectURL(blob);
      const media = new Audio();
      const signal = current.controller.signal;
      let abort;
      try {
        media.src = url;
        media.preservesPitch = true;
        media.playbackRate = fast ? 1.5 : 1;
        const ended = new Promise((resolve,reject) => {
          abort = () => {media.pause();resolve();};
          signal.addEventListener('abort',abort,{once:true});
          media.onended = resolve;
          media.onerror = () => reject(new Error('Clip unavailable'));
        });
        current.button.textContent = '再生停止';
        await Promise.all([media.play(),ended]);
      } finally {
        signal.removeEventListener('abort',abort);
        media.onended = media.onerror = null;
        media.removeAttribute('src');
        media.load();
        URL.revokeObjectURL(url);
      }
    }

    async function playClip(card,kind='normal',toggle=true) {
      const normal = kind==='normal';
      const toggleOff = toggle && active?.card===card && active.kind===kind;
      stopAudio();
      const {id,version,audio,rawAudio} = card.box;
      if (toggleOff || !(normal ? audio : audio || rawAudio)) return;
      const button = normal ? card.play : card.contextPlay;
      const contextual = !normal && audio && rawAudio;
      const raw = !normal && !audio && rawAudio;
      const current = {card,kind,withContext:contextual,button,label:button.textContent,
        tempo:normal && rawAudio ? new ReviewerSpeechTempo(16000) : null,
        sources:new Set(),controller:new AbortController()};
      active = current;
      button.textContent = '読込中・停止';
      button.setAttribute('aria-pressed','true');
      card.feedback.textContent = '';
      try {
        await openOutput();
        if (active !== current) return;
        const room = encodeURIComponent(connection.roomId);
        const token = connection.token();
        const options = {headers:token ? {Authorization:'Bearer '+token} : {},
          cache:'no-store', signal:current.controller.signal};
        const view = normal ? '&compact=1' : raw ? '&raw=1' : contextual ? '&context=1' : '';
        const url = connection.url+'/ai/api/rooms/'+room+'/clips/'+id+'?version='+version+view;
        if (card.box.rawAudio) {
          await playRecording(url,options,current);
        } else {
          const blob = await fetchReviewAudio(url,options);
          await playLegacy(blob,current,normal);
        }
        if (active === current) stopAudio();
      } catch (_) {
        if (active !== current) return;
        stopAudio();
        card.feedback.textContent = '原音を再生できませんでした。再生ボタンで再試行できます。';
      }
    }

    function newCard(id) {
      const row = document.createElement('li');
      row.className = 'ai-review-box';
      row.dataset.boxId = id;
      const top = document.createElement('div');
      top.className = 'ai-review-top';
      const number = document.createElement('strong');
      number.textContent = '箱 '+id;
      const state = document.createElement('span');
      const play = document.createElement('button');
      play.type = 'button';
      play.textContent = '通常再生';
      play.title = '箱 '+id+'の音声を1.5倍速で再生・停止';
      play.setAttribute('aria-pressed','false');
      const contextPlay = document.createElement('button');
      contextPlay.type = 'button';
      contextPlay.textContent = '前後含め聞き直し';
      contextPlay.setAttribute('aria-pressed','false');
      contextPlay.hidden = true;
      top.append(number,state,play,contextPlay);
      const text = document.createElement('p');
      text.className = 'ai-review-text';
      const note = document.createElement('p');
      note.className = 'ai-review-note';
      const feedback = document.createElement('p');
      feedback.className = 'ai-review-note';
      feedback.setAttribute('role','status');
      row.append(top,text,note,feedback);
      const card = {row,top,state,play,contextPlay,text,note,feedback};
      // Keep F12 available when a reviewer clicks replay while editing.
      for (const button of [play,contextPlay]) button.addEventListener('mousedown',event => {
        if (event.button===0 && document.activeElement===editor) event.preventDefault();
      });
      play.addEventListener('click',() => playClip(card));
      contextPlay.addEventListener('click',() => playClip(card,'context'));
      return card;
    }

    function update(box, fromSnapshot = false) {
      if (!enabled || !Number.isSafeInteger(box?.id) || !Number.isSafeInteger(box.version)) return;
      let card = cards.get(box.id);
      if (card && box.version < card.box.version) return;
      const followTail = !fromSnapshot && !lastId && list.scrollHeight-list.clientHeight-list.scrollTop < 4;
      if (!card) {
        card = newCard(box.id);
        cards.set(box.id,card);
        const next = Number(list.lastElementChild?.dataset.boxId) > box.id
          ? Array.from(list.children).find(row => Number(row.dataset.boxId) > box.id) : null;
        list.insertBefore(card.row,next||null);
      }
      if (active?.card===card && (card.box.version!==box.version || !(active.kind==='normal' ? box.audio : box.audio || box.rawAudio))) stopAudio();
      card.box = box;
      const released = box.delivered === true;
      const final = box.aiStatus === 'ready' || box.aiStatus === 'audio-only';
      let state = labels[box.aiStatus] || '校正待ち';
      if (box.skipReason==='silence') state = '無音';
      if (box.skipReason==='no-audio') state = '新しい音声なし';
      if (box.skipReason==='too-long') state = '音声が長いため未校正';
      if (final) state += released ? (box.acquired ? '・取得済み' : '・取得可能') : '・先行する箱の処理待ち';
      card.state.textContent = state;
      card.text.textContent = released && box.aiStatus === 'ready' ? box.text || '' : '';
      const notes = [];
      if (box.skipReason==='silence') notes.push('「無音を含む原音を再生」で、この箱の録音全体を確認できます。');
      if (box.skipReason==='no-audio') notes.push('この箱に新しく割り当てる録音はありません。デスクの原稿を確認してください。');
      if (box.skipReason==='too-long') notes.push('Geminiに渡せる長さを超えています。音声を聞いて校閲してください。');
      if (released && box.aiStatus === 'audio-only' && !box.skipReason) notes.push('原音を聞いて、必要な字幕を編集欄に入力してください。');
      if (box.approx && box.audio) notes.push('原音には前後の発話を含む場合があります。');
      card.note.textContent = notes.join(' ');
      card.play.disabled = !released || !box.audio;
      const contextual = box.audio && box.rawAudio;
      if (active?.button !== card.contextPlay) {
        card.contextPlay.textContent = contextual ? '前後含め聞き直し' :
          box.audio ? '等倍で聞き直し' : '無音を含む原音を再生';
      }
      card.contextPlay.title = contextual ? 'この箱の前後最大0.5秒を含めて等倍で再生' :
        box.audio ? '前後の録音がないため、この箱の音声だけを等倍で再生' : 'この箱の録音全体を等倍で再生';
      card.contextPlay.hidden = !box.rawAudio && !box.audio;
      card.contextPlay.disabled = !released;
      empty.hidden = true;
      if (followTail) list.scrollTop = list.scrollHeight;
      if (!fromSnapshot && lastId && tailSpace) positionWorkingBox(false);
      if (!fromSnapshot) refreshControls();
    }

    function nextBox() {
      const box = cards.get((lastId || 0)+1)?.box;
      return box?.delivered && !box.acquired && (box.aiStatus==='ready' || box.aiStatus==='audio-only') ? box : null;
    }

    let queued = null;
    function refreshControls() {
      if (!enabled) return;
      const request = taking || queued;
      takeButton.disabled = !!request || (!actions.available() && !actions.pendingSendId()) || !nextBox();
      const box = cards.get(request?.id ?? lastId)?.box;
      replayButton.disabled = (!request && !actions.available()) || !box?.audio;
      replayButton.title = request ? '箱 '+request.id+' を取得後に等倍で再生' :
        box?.rawAudio ? '直近の箱を前後0.5秒の範囲も含めて等倍で再生' : '直近の箱を等倍で再生';
    }

    function positionWorkingBox(align) {
      const card = cards.get(lastId);
      if (!card || !list.clientHeight) return;
      const viewportTop = list.getBoundingClientRect().top + list.clientTop;
      const currentTop = card.row.getBoundingClientRect().top;
      const previous = card.row.previousElementSibling;
      let target = previous ? previous.getBoundingClientRect().top : currentTop;
      // If the preceding box fills the viewport, retain its tail above the current heading.
      if (card.top.getBoundingClientRect().bottom - target > list.clientHeight) {
        target = Math.max(target,currentTop - Math.max(0,(list.clientHeight-card.top.offsetHeight)/2));
      }
      const scroll = Math.max(0,list.scrollTop + target - viewportTop);
      // Reserve only the space missing below the last actual box, even after a reload.
      const lastBottom = list.lastElementChild.getBoundingClientRect().bottom;
      const needed = Math.max(0,Math.ceil(target + list.clientHeight - lastBottom));
      if (needed !== tailSpace) {
        tailSpace = needed;
        list.style.setProperty('--review-tail-space',needed+'px');
      }
      if (align) {
        list.scrollTop = scroll;
        alignedScroll = list.scrollTop;
      }
    }

    new ResizeObserver(() => {
      // Preserve manual scrolling if the operator is looking at another box.
      positionWorkingBox(alignedScroll !== null && Math.abs(list.scrollTop-alignedScroll) < 2);
    }).observe(list);

    function setWorkingBox(id) {
      cards.get(lastId)?.row.removeAttribute('aria-current');
      workingLabel.remove();
      const card = cards.get(id);
      lastId = card?.box.id ?? null;
      if (!card) {
        tailSpace = 0;
        alignedScroll = null;
        list.style.removeProperty('--review-tail-space');
        acquired.textContent = '';
        return;
      }
      card.row.setAttribute('aria-current','true');
      card.top.prepend(workingLabel);
      acquired.textContent = '直近の取得：箱 '+id+(card.box.aiStatus==='audio-only'?'（音声のみ）':'');

      positionWorkingBox(true);
    }

    function disconnect() {
      stopAudio();
      if (taking) clearTimeout(taking.timer);
      queued = null;
      taking = null;
      setWorkingBox(null);
    }

    function unlockOutput() {
      // Unlock Firefox playback while the key or button gesture is active.
      try { openOutput().catch(()=>{}); } catch (_) {}
    }

    function replay() {
      if (!enabled || replayButton.disabled) return;
      const request = taking || queued;
      if (request) {
        // F2 replaces normal autoplay for this request, never replay the preceding box.
        stopAudio();
        unlockOutput();
        request.playback = 'context';
        acquired.textContent = '箱 '+request.id+' を取得後に等倍で再生します。';
      } else playClip(cards.get(lastId),'context',false);
    }

    function takeNext() {
      if (!enabled || takeButton.disabled) return;
      const box = nextBox();
      if (!box) return;
      const request = {id:box.id,version:box.version,sendId:actions.pendingSendId(),
        playback:autoplay.checked && box.audio ? 'normal' : null,focus:document.activeElement};
      if (request.playback) unlockOutput();
      if (request.sendId) {
        queued = request;
        acquired.textContent = '送出後に箱 '+box.id+' を取得します。';
        refreshControls();
      } else if (actions.available()) startTake(request);
    }

    // Only the original send-all acknowledgement can release one reserved F1.
    function finishQueued(acceptedSendId = null) {
      if (!queued) return;
      const request = queued;
      queued = null;
      const box = nextBox();
      if (request.sendId === acceptedSendId && actions.available() &&
          box?.id === request.id && box.version === request.version) {
        startTake(request);
      } else {
        acquired.textContent = '箱 '+request.id+' の取得予約を取り消しました。';
        refreshControls();
      }
    }

    function startTake(request) {
      taking = request;
      refreshControls();
      acquired.textContent = '箱 '+request.id+' を取得中…';
      // Retrying exactly this ID also covers a lost acknowledgement after acquisition.
      async function send() {
        if (taking !== request) return;
        let result;
        try { result = await actions.take(request.id); }
        catch (_) {
          if (taking===request) {
            acquired.textContent = '箱 '+request.id+' の受付を再確認しています。';
            request.timer = setTimeout(send,800);
          }
          return;
        }
        if (taking !== request) return;
        taking = null;
        if (result?.ok && result.box?.id===request.id) {
          stopAudio();
          update(result.box);
          setWorkingBox(request.id);
          if (document.activeElement===request.focus && document.activeElement!==editor) {
            editor.focus({preventScroll:true});
            const range=document.createRange();
            range.selectNodeContents(editor);
            range.collapse(false);
            const selection=window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
          }
          if (request.playback && result.box.audio) playClip(cards.get(lastId),request.playback,false);
        } else acquired.textContent = result?.error || '取得できませんでした。';
        refreshControls();
      }
      send();
    }

    for (const button of [takeButton,replayButton]) {
      button.addEventListener('mousedown',event=>{
        if (event.button===0 && document.activeElement===editor) event.preventDefault();
      });
    }
    takeButton.addEventListener('click',takeNext);
    replayButton.addEventListener('click',replay);

    function load(mode, boxes, acquiredId) {
      disconnect();
      cards.clear();
      list.replaceChildren();
      enabled = mode === 'complete-ai';
      title.textContent = enabled ? 'AI校正・原音リスト' : 'A・B・C 入力レビュー';
      get('monitors').hidden = enabled;
      list.hidden = !enabled;
      get('ai-review-tools').hidden = acquired.hidden = !enabled;
      empty.hidden = !enabled;
      editor.dataset.placeholder = enabled ? 'F1で取得した校正文が末尾に追加されます' : standardPlaceholder;
      help.textContent = enabled
        ? 'F1で次の箱を取得し、F2で等倍で聞き直します。' : standardHelp;
      title.closest('section').hidden = false;
      if (enabled) {
        for (const box of boxes) update(box,true);
        setWorkingBox(acquiredId);
        if (!lastId) list.scrollTop = list.scrollHeight;
        refreshControls();
      }
    }
    return {load,update,disconnect,takeNext,replay,finishQueued,refreshControls,get enabled(){return enabled;}};
  },
};
