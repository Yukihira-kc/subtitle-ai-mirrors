'use strict';
const deskSocket = SubtitleConnection.connect();
let deskListener, currentDeskState, deskOnline = false;
let deskMode = 'standard';
let comparisonLogAvailable = false, deskAudioContinuity = false;
let haveSnapshot = false, deskRetry, resolveRoomReady;
let deskConnection = {type:'waiting',message:'デスクに接続中…'};
const roomReady = new Promise(resolve => {resolveRoomReady=resolve;});
const deskWaiters = [];
function deskEvent(kind, value) {
  if (!haveSnapshot) return;
  if (kind === 'settings') currentDeskState.settings = value;
  if (kind === 'log') currentDeskState.raw.push(value);
  if (kind === 'box') {
    const i = currentDeskState.boxes.findIndex(box => box.id === value.id);
    if (i < 0) currentDeskState.boxes.push(value);
    else currentDeskState.boxes[i] = value;
  }
  deskListener?.({type:'event',kind,value});
}
for (const kind of ['box','log','settings']) deskSocket.on(kind, value => deskEvent(kind, value));
function setDeskConnection(type, message='') {
  deskConnection={type,message};
  deskOnline=type==='ready';
  deskListener?.(deskConnection);
}
function retryDesk(action, socketId, message) {
  setDeskConnection('waiting',message);
  deskRetry=setTimeout(()=>{
    if(deskSocket.id===socketId)action(socketId);
  },1000);
}
function loadDeskState(socketId) {
  const azureSpeech=location.pathname.endsWith('/azure.html');
  deskSocket.timeout(5000).emit('deskState',{azureSpeech},(error,snapshot)=>{
    if(deskSocket.id!==socketId)return;
    if(error || !snapshot?.ok){
      retryDesk(loadDeskState,socketId,'音声認識テキストを再取得しています…');
      return;
    }
    currentDeskState=snapshot;
    deskMode=snapshot.mode || 'standard';
    haveSnapshot=true;
    deskListener?.({type:'snapshot',state:snapshot});
    joinDesk(socketId);
  });
}
function joinDesk(socketId) {
  deskSocket.timeout(5000).emit('joinDesk',{},(error,result)=>{
    if(deskSocket.id!==socketId)return;
    if(error || !result?.ok){
      const message=error ? 'デスクへの接続を再試行しています…' : (result?.error||'デスクに接続できません')+'。自動で再試行します。';
      retryDesk(joinDesk,socketId,message);
      return;
    }
    deskMode=result.mode || deskMode;
    deskAudioContinuity=deskMode==='complete-ai' && result.audioContinuity===1 && typeof DeskPcmUpload==='function';
    comparisonLogAvailable=deskMode==='complete-ai' && result.comparisonLogAvailable===true;
    setDeskConnection('ready');
    resolveRoomReady();
    for(const ready of deskWaiters.splice(0))ready();
  });
}
deskSocket.on('connect',()=>loadDeskState(deskSocket.id));
deskSocket.on('disconnect',()=>{
  clearTimeout(deskRetry);
  haveSnapshot=false;
  setDeskConnection('waiting','デスクの再接続を待っています…');
});
addEventListener('pagehide',()=>deskSocket.disconnect());
addEventListener('pageshow',event=>{if(event.persisted)deskSocket.connect();});
function subscribeRoom(fn) {
  deskListener=fn;
  if (currentDeskState) fn({type:'snapshot',state:currentDeskState});
  fn(deskConnection);
}
async function roomUpload(meta, blob) {
  await roomReady;
  if (!deskOnline) await new Promise(resolve=>deskWaiters.push(resolve));
  const result=await deskSocket.timeout(30000).emitWithAck('publishBox',{...meta,clip:blob?await blob.arrayBuffer():null});
  if (!result.ok) throw Object.assign(Error(result.error), {retryable:result.retryable});
  return result;
}
function roomLink(role) {
  const page={desk:'desk.html',A:'index.html',B:'index.html',reviewer:'reviewer.html'}[role];
  const u=new URL(page,location.href);
  u.searchParams.set('room',SubtitleConnection.roomId);
  if(role==='A'||role==='B')u.searchParams.set('role',role);
  return u.href;
}
async function endDeskRoom() {
  const id=SubtitleConnection.roomId;
  if(id!=='practice') {
    await SubtitleConnection.api('/rooms/'+id,{method:'DELETE',token:SubtitleConnection.token()});
    if(typeof deskAudioUpload!=='undefined' && deskAudioUpload)await deskAudioUpload.journal.clear().catch(()=>{});
    SubtitleConnection.remember(id,'');
  }
  location.replace('/rooms.html');
}
