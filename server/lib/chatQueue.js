const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {validateConversationId}=require('../conversations');
const {pendingToolCalls}=require('./toolLoop');
const fail=(text,status=409)=>{throw Object.assign(Error(text),{status});};
const digest=text=>crypto.createHash('sha256').update(text).digest('hex');

// This bounded sidecar has a short synchronous transaction independent of the
// full-turn conversation lock. Queue acceptance never saves an unfinished tool
// transcript or gets overwritten by an in-flight conversation save.
function createChatQueue({directory,saveConversation,loadConversation,now=Date.now}={}){
 const epoch=crypto.randomUUID(),active=new Map(),memory=new Map();
 const file=id=>path.join(directory,validateConversationId(id)+'.json');
 function read(id,conversation){
  validateConversationId(id);let record;
  if(directory){try{const name=file(id),stat=fs.lstatSync(name);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>2*1024*1024)fail('Invalid saved chat queue.',500);record=JSON.parse(fs.readFileSync(name,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}}
  else record=memory.get(id);
  record=record?structuredClone(record):{version:1,id,epoch,revision:0,items:[]};
  if(record.version!==1||record.id!==id||!Array.isArray(record.items)||record.items.length>40)fail('Invalid saved chat queue.',500);
  if(record.epoch!==epoch){for(const item of record.items)if(item.state==='queued'){item.state='attention';item.target=null;}record.epoch=epoch;}
  // A caller reading a live queue usually already has the saved transcript.
  // Reload only when recovering receipts without a transcript snapshot.
  if(!record.items.some(item=>item.state==='queued'||item.state==='attention'))return record;
  const stored=conversation||loadConversation?.(id),known=new Set((stored?.messages||[]).map(message=>message.queuedMessageId).filter(Boolean));
  for(const item of record.items)if(known.has(item.id)&&['queued','attention'].includes(item.state)){item.state='added';delete item.text;}
  return record;
 }
 function write(record){
  record.revision++;record.updatedAt=now();
  const pending=record.items.filter(item=>['queued','attention'].includes(item.state)),receipts=record.items.filter(item=>!['queued','attention'].includes(item.state)).slice(-32);
  record.items=[...receipts,...pending].sort((a,b)=>a.created-b.created);
  if(Buffer.byteLength(JSON.stringify(record))>2*1024*1024)fail('The queued text exceeds the queue storage limit.',400);
  if(directory){fs.mkdirSync(directory,{recursive:true});if(fs.lstatSync(directory).isSymbolicLink())fail('Chat queue storage was redirected.',500);const target=file(record.id),temporary=target+'.'+crypto.randomUUID()+'.tmp';try{fs.writeFileSync(temporary,JSON.stringify(record),{flag:'wx'});fs.renameSync(temporary,target);}finally{fs.rmSync(temporary,{force:true});}}
  else memory.set(record.id,structuredClone(record));
 }
 const rows=record=>record.items.filter(item=>['queued','attention'].includes(item.state));
 function snapshot(conversation){const record=read(conversation.id,conversation);return {version:1,revision:record.revision,active:active.has(conversation.id),waitingForScreen:!!conversation.pendingTurn,items:rows(record).map(({hash,target,...item})=>item)};}
 function accept(conversation,{id,text,mode='queue'},limit){
  validateConversationId(id);if(typeof text!=='string'||!text.trim()||text.length>limit)fail('Queued text is empty or exceeds the message length limit.',400);
  if(!['queue','interrupt'].includes(mode))fail('Invalid queue mode.',400);
  text=text.trim();const record=read(conversation.id,conversation),existing=record.items.find(item=>item.id===id);
  if(existing){if(existing.hash!==digest(text))fail('This queued message ID already belongs to different text.');return {...snapshot(conversation),accepted:{id,state:existing.state}};}
  if(rows(record).length>=8)fail('The queue holds eight messages. Edit or remove an item first.',400);
  record.items.push({id,text,hash:digest(text),revision:1,state:'queued',mode,target:active.get(conversation.id)?.id||null,continuation:mode!=='interrupt'?conversation.pendingTurn?.toolCallId:null,created:now()});write(record);
  if(mode==='interrupt'){
   const running=active.get(conversation.id);if(running){running.interrupted=true;setImmediate(()=>{if(active.get(conversation.id)===running)running.cancel();});}
  }
  return {...snapshot(conversation),accepted:{id,state:'queued'}};
 }
 function edit(conversation,id,revision,text,limit){
  const record=read(conversation.id,conversation),item=record.items.find(item=>item.id===id);
  if(!item||!['queued','attention'].includes(item.state)||item.revision!==revision)fail('The message changed or was already added to chat. Refresh the queue.');
  if(typeof text!=='string'||!text.trim()||text.length>limit)fail('Use nonempty text within the message length limit.',400);
  item.text=text.trim();item.hash=digest(item.text);item.revision++;write(record);return snapshot(conversation);
 }
 function remove(conversation,id,revision){
  const record=read(conversation.id,conversation),item=record.items.find(item=>item.id===id);
  if(!item||!['queued','attention'].includes(item.state)||item.revision!==revision)fail('The message changed or was already added to chat. Refresh the queue.');
  item.state='removed';delete item.text;item.revision++;write(record);return snapshot(conversation);
 }
 // Only a settled transcript may receive user text. Canonical history is saved
 // first; receipt reconciliation makes a crash between the two writes safe.
 function apply(conversation,items,notify){
  if(!items.length||pendingToolCalls(conversation.messages).length)return [];
  const record=read(conversation.id,conversation),added=[],start=conversation.messages.length;
  for(const selected of items){const item=record.items.find(row=>row.id===selected.id);if(!item||!['queued','attention'].includes(item.state))continue;
   if(!conversation.messages.some(message=>message.queuedMessageId===item.id)){const message={role:'user',content:item.text,queuedMessageId:item.id};conversation.messages.push(message);added.push(message);}
   item.state='added';delete item.text;item.revision++;
  }
  try{saveConversation(conversation);}catch(error){conversation.messages.length=start;throw error;}
  // A crash between transcript save and this receipt cannot duplicate input:
  // the canonical queuedMessageId is checked before every insertion.
  write(record);if(added.length)notify?.({type:'queued_messages_added',messages:added.map(message=>({id:message.queuedMessageId,text:message.content}))});return added;
 }
 function consume(conversation,notify){const running=active.get(conversation.id);if(!running||running.interrupted)return [];return apply(conversation,rows(read(conversation.id,conversation)).filter(item=>item.target===running.id&&item.mode!=='interrupt'),notify);}
 function previewDispatch(conversation,id){
  const item=read(conversation.id,conversation).items.find(row=>row.id===id);if(!item||!['queued','attention'].includes(item.state))fail('This message was already added or removed. Refresh the chat queue.');
  if(conversation.messages.some(message=>message.queuedMessageId===id))fail('This message is already in chat history. Reload the conversation.');
  return item;
 }
 function dispatch(conversation,id,notify){
  const item=previewDispatch(conversation,id);
  const added=apply(conversation,[item],notify);if(!added.length)fail('Finish the pending tool or screen capture before sending queued text.');return added[0];
 }
 // A run ID prevents a later task from consuming an old stopped task's queue.
 // Capture pauses may bind to their explicit continuation; failures need review.
 function attach(id,cancel,continuation){
  if(active.has(id))fail('A chat turn is already active.');const run={id:crypto.randomUUID(),cancel,interrupted:false};
  if(continuation){const record=read(id);let changed=false;for(const item of rows(record))if(item.state==='queued'&&item.continuation===continuation){item.target=run.id;delete item.continuation;changed=true;}if(changed)write(record);}
  // Publish the active run only after its continuation has been saved.
  active.set(id,run);
  return (success,paused)=>{if(active.get(id)!==run)return;active.delete(id);const record=read(id);let changed=false;for(const item of rows(record))if(item.target===run.id){item.target=null;if(!success||run.interrupted)item.state='attention';else if(paused)item.continuation=paused;changed=true;}if(changed)write(record);};
 }
 function forget(id){if(active.has(id))fail('Stop the active chat before deleting its queue.');if(directory)fs.rmSync(file(id),{force:true});else memory.delete(id);}
 return {snapshot,accept,edit,remove,consume,previewDispatch,dispatch,attach,forget,isActive:id=>active.has(id)};
}
module.exports={createChatQueue};
