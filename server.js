const express = require('express');
const path = require('path');
const {createHash}=require('node:crypto');
const http = require('http');
const {Server} = require('socket.io');
const app = express();
const server = http.createServer(app);
app.get('/healthz', (_, res) => res.json({app:'subtitle-ai-mirrors'}));
app.get('/', (_, res) => res.redirect('/rooms.html'));
const installSpeechUsage = require('./speech-usage');
const readSpeechRegions=installSpeechUsage(app);
app.use(express.static(path.join(__dirname, 'public')));
const Pagination=require('./pagination.js');
const createReviewerDraft=require('./reviewer-draft');
const {createAiQueue,createAiBoxReview}=require('./ai-box-review');
const {createComparisonLog}=require('./comparison-log');
const {parseDictionary}=require('./gemini-dictionary');
const {createGeminiReview,GeminiKeyCheckError}=require('./gemini-review');
const aiSchedule=createAiQueue();
const azureSpeechKeyLinks={
  F0:installSpeechUsage.portalKeysUrl(process.env,'F0'),
  S0:installSpeechUsage.portalKeysUrl(process.env,'S0'),
};
const io=new Server(server,{path:'/ai/socket.io',maxHttpBufferSize:9*1024*1024,cors:{origin:'*'}});
function createRoomRuntime(roomId,mode){
const channel='room:'+roomId,reviewChannel=channel+':reviewers',deskChannel=channel+':desk';
const broadcast=()=>io.to(channel);
let provider=null, checkingKey=null, dictionary=null, dictionaryRegistration=null, disposed=false;
function stopDictionaryUpload(){
  dictionaryRegistration?.abort();
  dictionaryRegistration=null;
}
function clearDeskCredentials(){
  checkingKey?.abort();
  checkingKey=null;
  stopDictionaryUpload();
  provider=null;
}
async function setGeminiKey(socket,data,ack){
  if(typeof ack!=='function')return;
  if(!ai || !boxes.isDesk(socket.id))return ack({ok:false,error:'完全AI版のデスクとして入室してください。'});
  const key=typeof data?.key==='string'?data.key.trim():'';
  if(!key || key.length>2048 || /\s/.test(key))return ack({ok:false,error:'Gemini APIキーを確認してください。'});
  checkingKey?.abort();
  const check=checkingKey=new AbortController();
  try {
    const review=createGeminiReview(key);
    await review.validateKey(check.signal,()=>socket.emit('geminiKeyRetrying'));
    if(check.signal.aborted || disposed || !boxes.isDesk(socket.id))return ack({ok:false,error:'デスクでキーを再設定してください。'});
    const keyHash=createHash('sha256').update(key).digest('hex');
    if(provider?.keyHash!==keyHash)stopDictionaryUpload();
    provider={review,keyHash};
    if(dictionary && dictionary.keyHash!==keyHash){
      dictionary=null;
      notifyDictionary(null);
    }
    ack({ok:true});
  } catch (error) {
    if(check.signal.aborted || disposed || !boxes.isDesk(socket.id))return ack({ok:false,error:'デスクのキー確認を中止しました。'});
    ack({ok:false,error:error instanceof GeminiKeyCheckError ? error.message : '字幕サーバーでGeminiのキー設定を完了できませんでした。'});
  } finally {
    if(checkingKey===check)checkingKey=null;
  }
}
function dictionaryState(){
  if(!dictionary)return null;
  const {name,count,expiresAt}=dictionary;
  return {name,count,expiresAt};
}
function notifyDictionary(metadata){
  const recipients=boxes.deskId?[reviewChannel,boxes.deskId]:[reviewChannel];
  io.to(recipients).emit('geminiDictionary',metadata);
}
function isDictionaryEditor(socket){
  return !!ai && (socket.id===reviewer || boxes.isDesk(socket.id));
}
async function registerDictionary(socket,data,ack){
  if(typeof ack!=='function')return;
  if(!isDictionaryEditor(socket))
    return ack({ok:false,error:'完全AI版のデスクまたは校閲画面から辞書を登録してください。'});
  if(!provider)return ack({ok:false,error:'デスクでGemini APIキーを設定してから登録してください。'});
  if(dictionaryRegistration)return ack({ok:false,error:'別の辞書を登録中です。完了後にもう一度お試しください。'});
  const name=typeof data?.name==='string'?path.basename(data.name.replaceAll('\\','/')).trim():'';
  if(!name || name.length>255)return ack({ok:false,error:'辞書ファイル名を確認してください。'});
  let parsed;
  try {
    parsed=parseDictionary(data.file);
  } catch (error) {
    return ack({ok:false,error:error.message});
  }
  const {review,keyHash}=provider;
  const registration=dictionaryRegistration=new AbortController();
  try {
    const uploaded=await review.registerDictionary(parsed.text,registration.signal);
    if(disposed || registration.signal.aborted || provider?.keyHash!==keyHash || !isDictionaryEditor(socket))
      return ack({ok:false,error:'登録中に接続が変わりました。辞書を再登録してください。'});
    dictionary={...uploaded,keyHash,name,count:parsed.count};
    const metadata=dictionaryState();
    notifyDictionary(metadata);
    ack({ok:true,dictionary:metadata});
  } catch {
    ack({ok:false,error:'Geminiに辞書を登録できませんでした。もう一度お試しください。'});
  } finally {
    if(dictionaryRegistration===registration)dictionaryRegistration=null;
  }
}
const comparison=mode==='complete-ai'?createComparisonLog():null;
const ai=mode==='complete-ai'?createAiBoxReview({
  schedule:aiSchedule,
  timeoutMs:Number(process.env.GEMINI_REVIEW_TIMEOUT_MS),
  provider:()=>provider?.review,
  dictionary:()=>dictionary,
  clip:(id,version)=>boxes.readAiClip(id,version),
  audioInfo:(id,version)=>boxes.audioInfo(id,version),
  notify:card=>{boxes.refresh(card.id);io.to(reviewChannel).emit('aiReviewBox',card);},
  appendToDraft:(boxId,text,key)=>{
    const item={id:++seq,key,boxId,text,at:Date.now()};
    reviewerDraft.append(item);
    io.to(reviewChannel).emit('reviewItem',item);
  },
  onTake:(id,audioOnly)=>comparison.acquire(id,raw.at(-1)?.id??0,audioOnly),
  retainReplay:id=>boxes.retainReplay(id),
}):null;
const boxes = require('./boxes')(ai ? ()=>io.to(deskChannel) : broadcast,{
  mode,ai,canJoinDesk:s=>!ai || s.id!==reviewer,onLeaveDesk:clearDeskCredentials,
});
const receipts = new Map();
let columnsInitialized=false;
const order=['A','B','C'], inputs={A:'',B:'',C:''};
let active=null,reviewer=null,seq=0;
let currentIndex=0;
const roleOwners={A:null,B:null,C:null};
const roleSockets={A:new Set(),B:new Set(),C:new Set()};
function isRoleConnected(role){return roleSockets[role].size>0;}
function getPresence(){return {A:isRoleConnected('A'),B:isRoleConnected('B'),C:isRoleConnected('C')};}
function broadcastPresence(){broadcast().emit('presence',getPresence());}
function findNextConnected(startIndex){
  for(let i=1;i<=order.length;i++){
    const index=(startIndex+i)%order.length,role=order[index];
    if(isRoleConnected(role))return {role,index};
  }
  return null;
}
function removeSocketFromRole(socket){
  const role=socket.data.role;
  if(!order.includes(role))return;
  roleSockets[role].delete(socket.id);socket.data.role=null;
  if(!isRoleConnected(role)){inputs[role]='';broadcast().emit('typing',{key:role,value:''});}
  if(active===role&&!isRoleConnected(role)){
    const next=findNextConnected(order.indexOf(role));
    active=next?next.role:null;if(next)currentIndex=next.index;
    broadcast().emit('active',active);
  }
  broadcastPresence();
}
const session=Date.now().toString(36),raw=[],history=[],requests=new Map();
const reviewerDraft=createReviewerDraft(session,raw);
let settings={columns:15,mode:'page',keyColor:'#00ff00',fontSize:32,lineCount:2,captionFont:'noto-sans-jp',textColor:'#ffffff',outline:true,fontWeight:'normal'};
let throughMode=false;
let display={lines:[],id:0};
let displayItem=null,displayStartedAt=0,displayTimer=null;
const waiting=[];
const outputs=new Set();
let displayAuthority=null;
function authority(){return outputs.values().next().value||reviewer;}
function resetClock(){if(displayTimer)clearTimeout(displayTimer);displayTimer=null;displayStartedAt=0;displayAuthority=authority();broadcast().emit('caption',display);}
const MIN_DISPLAY_MS=2000;
const MAX_CAPTION_LINE_LENGTH=10000;
function normalizeLine(text){
  const chars=[...String(text)];
  if(chars.length===settings.columns+1&&/[。、]$/.test(text)){
    chars[chars.length-1]=chars[chars.length-1]==='。'?'｡':'､';
  }
  return chars.join('');
}
function wrapLine(text){const out=[];let current='',used=0;for(const ch of [...text]){const weight=(ch==='｡'||ch==='､')?0.5:1;if(current&&used+weight>settings.columns+0.5){out.push(current);current='';used=0;}current+=ch;used+=weight;}if(current||!out.length)out.push(current);return out;}
function queueState(){io.to(reviewChannel).emit('captionQueue',waiting.slice());}
function finishCurrent(){if(!displayItem)return;if(!displayItem.presented){displayItem=null;return;}history.push(displayItem);io.to(reviewChannel).emit('subtitleLog',displayItem);displayItem=null;}
function showQueued(){
  if(!waiting.length)return;
  if(displayItem){
    if(!displayStartedAt)return;
    const remaining=MIN_DISPLAY_MS-(Date.now()-displayStartedAt);
    if(remaining>0){
      if(displayTimer)clearTimeout(displayTimer);
      displayTimer=setTimeout(()=>{displayTimer=null;showQueued();},remaining);
      return;
    }
    finishCurrent();
  }
  const item=waiting.shift();displayItem=item;displayStartedAt=0;displayAuthority=authority();
  const previous=display.columns===item.columns&&display.lineCount===item.lineCount?display.lines:[];
  display={id:item.id,columns:item.columns,lineCount:item.lineCount,lines:settings.mode==='page'?item.lines:[...previous,...item.lines].slice(-item.lineCount)};
  broadcast().emit('caption',display);queueState();
  if(waiting.length)showQueued();
}
function enqueueCaption(lines){
  const pages=Pagination.pages(lines,settings.columns,settings.lineCount);
  const items=pages.map(lines=>({id:++seq,lines,columns:settings.columns,lineCount:settings.lineCount,at:Date.now()}));
  waiting.push(...items);queueState();showQueued();
  return items;
}
function clearCurrent(){
  if(displayTimer){clearTimeout(displayTimer);displayTimer=null;}
  waiting.length=0;finishCurrent();display={id:++seq,lines:[]};displayStartedAt=0;broadcast().emit('caption',display);queueState();showQueued();
}
function presence(){return getPresence();}
function state(){broadcast().emit('presence',presence());broadcast().emit('active',active);}
function next(after){const p=presence(),start=order.indexOf(after);return [1,2,3].map(n=>order[(start+n+3)%3]).find(k=>p[k])||null;}
function snapshot(s){s.emit('settings',settings);s.emit('caption',display);}
function connect(s){
  boxes.connect(s);
  s.on('comparisonRecognition',(data,ack)=>{
    if(typeof ack!=='function')return;
    if(!comparison || !boxes.isDesk(s.id))return ack({ok:false,error:'完全AI版のデスクとして入室してください。'});
    ack(comparison.recordRecognition(data));
  });
  function saveDraft(draft){
    if(s.id!==reviewer)return {ok:false,error:'校閲者として未接続です'};
    const result=reviewerDraft.save(draft);
    if(result.ok)comparison?.save(draft);
    return result;
  }
  s.on('getComparisonLog',(data,ack)=>{
    if(typeof ack!=='function')return;
    if(!comparison || s.id!==reviewer)return ack({ok:false,error:'完全AI版の校閲担当として入室してください。'});
    if(data?.draft!==undefined){
      const saved=saveDraft(data.draft);
      if(!saved.ok)return ack(saved);
    }
    ack({ok:true,log:comparison.snapshot(session,ai.comparisonBoxes(),reviewerDraft.text)});
  });
  s.on('setGeminiKey',(data,ack)=>setGeminiKey(s,data,ack));
  s.on('getGeminiDictionary',(_,ack)=>{
    if(typeof ack!=='function')return;
    if(!isDictionaryEditor(s))return ack({ok:false,error:'完全AI版の担当として接続してください。'});
    ack({ok:true,dictionary:dictionaryState()});
  });
  s.on('registerGeminiDictionary',(data,ack)=>registerDictionary(s,data,ack));
  s.on('deskState', async (data, ack) => {
    if(typeof ack!=='function')return;
    if(ai && s.id===reviewer)return ack({ok:false,error:'校閲担当として接続中です。'});
    if(ai)s.join(deskChannel);
    const azureSpeechRegions=ai && data?.azureSpeech===true?await readSpeechRegions():undefined;
    if(s.connected)ack({ok:true,mode,boxes:boxes.list(),settings,raw,azureSpeechRegions,azureSpeechKeyLinks:ai?azureSpeechKeyLinks:undefined});
  });
  snapshot(s);s.emit('version','v29.5');s.emit('presence',getPresence());s.emit('active',active);
  s.on('joinOutput',()=>{outputs.add(s.id);if(authority()!==displayAuthority)resetClock();else s.emit('caption',display);});
  s.on('captionPresented',({id,visible}={})=>{
    if(s.id!==authority()||!displayItem||id!==display.id)return;
    if(!visible){if(displayTimer)clearTimeout(displayTimer);displayTimer=null;displayStartedAt=0;return;}
    if(!displayStartedAt){displayItem.presented=true;io.to(reviewChannel).emit('captionLogged',displayItem);displayStartedAt=Date.now();showQueued();}
  });
  s.on('register',({key,operatorId}={},ack)=>{
    if(ai){
      const error='完全AI版の担当はデスクと校閲です。';
      s.emit('roleError',error);if(typeof ack==='function')ack({ok:false,error});return;
    }
    if(!order.includes(key))return;
    if(s.id===reviewer)return;
    const sameOperator=typeof operatorId==='string'&&operatorId.length<=80&&roleOwners[key]===operatorId;
    if([...roleSockets[key]].some(id=>id!==s.id)){
      if(!sameOperator){s.emit('roleError','この担当は接続中です');return;}
      for(const id of [...roleSockets[key]])if(id!==s.id){const previous=io.sockets.sockets.get(id);if(previous){previous.data.role=null;previous.disconnect(true);}roleSockets[key].delete(id);}
    }
    roleOwners[key]=typeof operatorId==='string'&&operatorId.length<=80?operatorId:null;
    if(s.data.role&&s.data.role!==key)removeSocketFromRole(s);
    s.data.role=key;roleSockets[key].add(s.id);
    if(!active||!isRoleConnected(active)){active=key;currentIndex=order.indexOf(key);}
    state();Object.entries(inputs).forEach(([key,value])=>s.emit('typing',{key,value}));
    s.emit('operatorSnapshot',{session,raw:raw.slice(),boxes:boxes.list()});if(typeof ack==='function')ack({ok:true});
  });
  s.on('typing',({key,value}={})=>{if(key!==s.data.role||!order.includes(key))return;inputs[key]=String(value||'');s.to(channel).emit('typing',{key,value:inputs[key]});});
  s.on('send',({key,text,request,box,epoch}={},ack)=>{
    if(typeof ack!=='function')return;
    if(!order.includes(key)||key!==s.data.role||typeof request!=='string'||request.length>100||epoch!==session)
      return ack({ok:false,error:'再接続後に原稿を確認してください'});
    const receipt=key+'/'+request;
    if(receipts.has(receipt))return ack({ok:true});
    const owned=boxes.held(key);
    if(key!==active || !String(text||'').trim() || (box??null)!==(owned?.id??null))
      return ack({ok:false,error:'送信の番・原稿・取得ボックスを確認してください'});
    boxes.finish(owned);
    const item={id:++seq,key,text:String(text||''),at:Date.now()};reviewerDraft.append(item);inputs[key]='';
    broadcast().emit('log',item);io.to(reviewChannel).emit('reviewItem',item);broadcast().emit('typing',{key,value:''});
    const following=findNextConnected(currentIndex);
    active=following?following.role:null;if(following)currentIndex=following.index;state();
    receipts.set(receipt,true);ack({ok:true});
  });
  s.on('joinReviewer',(options,ack)=>{
    if(ai && boxes.isDesk(s.id)){if(typeof ack==='function')ack({ok:false,error:'デスクとして接続中です。'});return;}
    if(s.data.role){if(typeof ack==='function')ack({ok:false,error:'入力担当として接続中です'});return;}
    if(reviewer&&reviewer!==s.id){if(typeof ack==='function')ack({ok:false,code:'reviewer_busy',error:'校閲者は既に接続中です'});return;}
    const admission=reviewerDraft.join(options);
    if(!admission.ok){if(typeof ack==='function')ack(admission);return;}
    if(ai)s.leave(deskChannel);
    reviewer=s.id;s.join(reviewChannel);if(authority()!==displayAuthority)resetClock();
    if(typeof ack==='function')ack({...admission,session,mode,comparisonLogAvailable:!!ai,sendAllAvailable:!!ai,aiBoxes:ai?.list(),aiAcquiredId:ai?.acquiredId,raw,history,presentedCaption:displayItem?.presented?displayItem:null,waiting:waiting.slice(),display,settings,inputs,presence:presence(),active,throughMode,columnsInitialized});
  });
  s.on('takeAiReviewBox',(data,ack)=>{
    if(typeof ack!=='function')return;
    if(!ai || s.id!==reviewer || data?.session!==session)
      return ack({ok:false,error:'校閲画面の接続を確認してください。'});
    ack(ai.take(data.id));
  });
  s.on('saveReviewDraft',(draft,ack)=>{
    const result=saveDraft(draft);
    if(typeof ack==='function')ack(result);
  });
  s.on('setSettings',(change={},ack)=>{
    if(s.id!==reviewer){if(typeof ack==='function')ack({ok:false});return;}
    if(!change||typeof change!=='object')return;
    if(Number.isInteger(change.columns)&&change.columns>=10&&change.columns<=40){settings.columns=change.columns;columnsInitialized=true;}
    if(Number.isInteger(change.lineCount)&&change.lineCount>=1&&change.lineCount<=5)settings.lineCount=change.lineCount;
    if(Number.isInteger(change.fontSize)&&change.fontSize>=16&&change.fontSize<=64)settings.fontSize=change.fontSize;
    if(['noto-sans-jp','noto-serif-jp'].includes(change.captionFont))settings.captionFont=change.captionFont;
    if(/^#[0-9a-f]{6}$/i.test(change.textColor||''))settings.textColor=change.textColor;
    if(typeof change.outline==='boolean')settings.outline=change.outline;
    if(['normal','bold'].includes(change.fontWeight))settings.fontWeight=change.fontWeight;
    if(['page','scroll'].includes(change.mode))settings.mode=change.mode;
    if(/^#[0-9a-f]{6}$/i.test(change.keyColor||''))settings.keyColor=change.keyColor;
    broadcast().emit('settings',settings);if(typeof ack==='function')ack({ok:true});
  });
  s.on('setThroughMode',({enabled}={},ack)=>{
    if(s.id!==reviewer){if(typeof ack==='function')ack({ok:false,error:'校閲者として未接続です'});return;}
    throughMode=enabled===true;broadcast().emit('throughMode',throughMode);
    if(typeof ack==='function')ack({ok:true,enabled:throughMode});
  });
  s.on('captionAction',(request,ack)=>{
    const reply=x=>{if(typeof ack==='function')ack(x);};
    if(s.id!==reviewer)return reply({ok:false,error:'校閲者として未接続です'});
    if(!request||typeof request.id!=='string')return reply({ok:false,error:'送出IDがありません'});
    if(requests.has(request.id))return reply(requests.get(request.id));
    let resultId=display.id, revision;
    if(request.kind==='out'){
      clearCurrent();
      resultId=display.id;
    }
    else if(request.kind==='send'||request.kind==='send-all') {
      let lines;
      if(request.kind==='send-all'){
        if(!ai||typeof request.draft?.text!=='string')return reply({ok:false,error:'完全AI版の校閲画面から全文を送出してください。'});
        // Keep one operation within the existing size budget for two manual lines.
        if(request.draft.text.length>2*MAX_CAPTION_LINE_LENGTH+1){
          return reply({ok:false,code:'DRAFT_TOO_LARGE',error:'全文送出できる長さを超えています。原稿を分けて送出してください。'});
        }
        lines=request.draft.text.replace(/\r\n?/g,'\n').split('\n').filter(line=>line.trim());
        if(!lines.length)return reply({ok:false,error:'送出する原稿がありません。'});
      }else{
        lines=request.lines;
        if(!Array.isArray(lines)||lines.length<1||lines.length>2||lines.some(x=>typeof x!=='string'||x.length>MAX_CAPTION_LINE_LENGTH))return reply({ok:false,error:'送出内容が不正です'});
      }
      const accepted=reviewerDraft.send(request);
      if(!accepted.ok)return reply(accepted);
      revision=accepted.revision;
      const items=enqueueCaption(lines);
      resultId=items[0].id;
      comparison?.send(request,lines,items[0].at);
    }
    else return reply({ok:false,error:'送出操作が不正です'});
    const result={ok:true,id:resultId,queued:request.kind!=='out'};
    if(revision!==undefined)result.revision=revision;
    requests.set(request.id,result);reply(result);
  });
  s.on('disconnect',()=>{outputs.delete(s.id);if(reviewer===s.id)reviewer=null;if(authority()!==displayAuthority)resetClock();removeSocketFromRole(s);});
}
return {connect,openClip:boxes.openClip,dispose(){disposed=true;clearDeskCredentials();dictionary=null;ai?.dispose();boxes.dispose();receipts.clear();if(displayTimer)clearTimeout(displayTimer);waiting.length=0;raw.length=0;history.length=0;requests.clear();}};
}
require('./rooms')(app,io,createRoomRuntime);
const PORT=Number(process.env.PORT??3001);
server.listen(PORT,'0.0.0.0',()=>console.log('subtitle AI mirror on port '+server.address().port));
