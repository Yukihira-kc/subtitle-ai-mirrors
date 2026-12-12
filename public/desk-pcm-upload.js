'use strict';

// The archive is addressed in 16 kHz samples. A socket acknowledgement covers
// the contiguous prefix accepted by the room, including idempotent retries.
class DeskPcmUpload {
  constructor({journal, call, connected, report}) {
    this.journal = journal;
    this.call = call;
    this.connected = connected;
    this.report = report;
    this.sessions = new Map();
    this.localSaveFailed = false;
    this.timer = null;
  }

  remember(operation) {
    return operation.catch(() => {
      this.localSaveFailed = true;
      this.report('この端末に未送信データを一時保存できません。サーバーへの転送状況を確認してください。');
    });
  }

  state(id) {
    if (!this.sessions.has(id)) this.sessions.set(id,{id, confirmed:0, end:0, chunks:[], sending:null, publishing:null});
    return this.sessions.get(id);
  }

  append(id, start, pcm, startsRun=false) {
    const session = this.state(id);
    if (start !== session.end || !pcm.length) throw Error('録音の連続位置を確認できません。');
    session.chunks.push({start,pcm,startsRun});
    session.end = start + pcm.length;
    this.remember(this.journal.putPcm(id,start,pcm,startsRun));
    this.schedule(200);
  }

  schedule(ms) {
    if (this.timer !== null || !this.connected()) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      try {
        for (const s of this.sessions.values()) {
          if (s.end > s.confirmed) await this.flush(s.id,s.end);
        }
      } catch (error) {
        this.report('原音を保持して再送します。'+error.message);
        this.schedule(1500);
      }
    },ms);
  }

  async flush(id,end) {
    const s = this.state(id);
    while (s.confirmed < end) {
      if (!this.connected()) throw Error('デスクの再接続を待っています。');
      if (s.publishing) {await s.publishing;continue;}
      if (!s.sending) s.sending = this.sendChunk(s).finally(() => { s.sending = null; });
      await s.sending;
    }
  }

  chunk(s,start,stop) {
    if(stop<=start) throw Error('転送する原音がまだありません。');
    const data=new Int16Array(stop-start);
    const runStarts=[];
    let pos=start;
    for(const block of s.chunks) {
      if(pos===stop)break;
      if(block.start>pos)break;
      const offset=pos-block.start;
      if(offset>=block.pcm.length)continue;
      // Attach the marker to the very first sample after a restart, whether
      // uploaded in the background, by F12 or from the recovery journal.
      if(block.startsRun && offset===0 && pos>0)runStarts.push(pos);
      const count=Math.min(block.pcm.length-offset,stop-pos);
      data.set(block.pcm.subarray(offset,offset+count),pos-start);
      pos+=count;
    }
    if(pos!==stop)throw Error('未送信の原音の一部を読み出せません。');
    return {start,pcm:data.buffer,...(runStarts.length ? {runStarts} : {})};
  }

  confirm(s,end,expected) {
    if(!Number.isSafeInteger(end) || end<expected)throw Error('録音の保存を確認できません。');
    s.confirmed=Math.max(s.confirmed,end);
    s.end=Math.max(s.end,s.confirmed);
    let discard=0;
    while(discard<s.chunks.length && s.chunks[discard].start+s.chunks[discard].pcm.length<=s.confirmed)discard++;
    if(discard)s.chunks.splice(0,discard);
    this.remember(this.journal.ackPcm(s.id,s.confirmed));
  }

  async sendChunk(s) {
    const start=s.confirmed, end=Math.min(start+65536,s.end);
    const reply=await this.call('deskPcm',{session:s.id,...this.chunk(s,start,end)});
    if(!reply?.ok)throw Error(reply?.error || '録音を送信できません。');
    this.confirm(s,reply.end,end);
  }

  async publish(meta,send) {
    const {session,end}=meta.audioRange, s=this.state(session);
    if(end-s.confirmed>65536)await this.flush(session,end-65536);
    if(s.confirmed>=end)return send(meta);
    // Include the latest audio in the same F12 request. A new microphone block
    // should not force an extra client/server round trip before inference.
    const start=s.confirmed;
    const pcmTail=this.chunk(s,start,end);
    s.publishing=send({...meta,pcmTail}).then(reply=>this.confirm(s,reply.pcmEnd,end));
    try {await s.publishing;} finally {s.publishing=null;}
  }

  hasPending() {
    return Array.from(this.sessions.values()).some(s=>s.confirmed<s.end);
  }

  async restore(current) {
    const reply=await this.call('deskPcmState',{});
    if(!reply?.ok || !Array.isArray(reply.sessions))throw Error(reply?.error || '保存済みの録音を照会できません。');
    let saved={chunks:[],boxes:[]};
    try {saved=await this.journal.restore();}
    catch {this.localSaveFailed=true;this.report('端末の一時保存を読み出せません。サーバー保存分を確認します。');}
    const assigned=new Map();
    for(const row of reply.sessions) {
      const s=this.state(row.session);
      s.confirmed=row.end;s.end=Math.max(s.end,row.end);
      assigned.set(row.session,row.assigned);
    }
    const clean=new Set();
    for(const block of saved.chunks) {
      const s=this.state(block.session);
      if(block.start+block.pcm.length<=s.confirmed) {
        clean.add(s);
        continue;
      }
      s.chunks.push(block);
      s.end=Math.max(s.end,block.start+block.pcm.length);
    }
    for(const s of clean)this.remember(this.journal.ackPcm(s.id,s.confirmed));
    // Keep each older recording's orphan tail ahead of later recordings.
    // The room returns sessions in first-upload order; the desk journal keeps
    // the F12 order of named boxes, including zero-length spans.
    const bySession=new Map();
    for(const s of this.sessions.values())bySession.set(s.id,[]);
    for(const box of saved.boxes) {
      const r=box.audioRange;
      if(!bySession.has(r.session))bySession.set(r.session,[]);
      bySession.get(r.session).push(box);
      assigned.set(r.session,Math.max(assigned.get(r.session)||0,r.end));
    }
    const boxes=[];
    for(const [id,items] of bySession) {
      boxes.push(...items);
      const s=this.sessions.get(id), start=assigned.get(id)||0;
      if(!s || id===current || s.end<=start)continue;
      boxes.push({key:id+'/recovered-'+start+'-'+s.end,version:1,text:'',approx:true,forReview:true,
        audioRange:{session:id,start,end:s.end,playStart:start,silenceOnly:false}});
    }
    this.schedule(0);
    return boxes;
  }
}
if(typeof module!=='undefined' && module.exports)module.exports=DeskPcmUpload;
