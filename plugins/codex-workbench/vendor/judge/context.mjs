import { redactText } from '../redaction.mjs';
const textOf = blocks => (blocks ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
const bounded = (value, n) => { const text=redactText(String(value ?? '')).text.replace(/\b(authorization|proxy-authorization)\s*:\s*(?:bearer|basic)\s+\S+/gi, '$1: [REDACTED]'); return text.length<=n?text:text.slice(0,Math.floor((n-19)*0.7))+'\n[excerpt omitted]\n'+text.slice(-Math.floor((n-19)*0.3)); };
export function conversationContext(session, { since = -Infinity, limit = 8, maxChars = 1800 } = {}) {
 return (session.snapshotEvents?.() ?? []).filter(e=>e.seq>=since && ['user/message','assistant/message'].includes(e.type))
  .filter(e=>e.type!=='assistant/message'||!e.data.interrupted).slice(-limit).map(e=>({seq:e.seq,role:e.type==='user/message'?'user':'assistant',text:bounded(textOf(e.type==='user/message'?e.data.content:e.data.message?.content),maxChars)}));
}
export function taskContext(session, objective, draft, candidates) {
 return compactTaskState({objective,conversation:conversationContext(session),draft,candidates});
}
export function memoryContext(session, turn, snapshot, records) {
 const conversation=conversationContext(session,{since:turn.seq,limit:6,maxChars:700});
 const assistant=conversation.filter(x=>x.role==='assistant');
 // Extract from the full current answer rather than its display-sized conversation excerpt.
 const events=(session.snapshotEvents?.()??[]).filter(e=>e.seq>=turn.seq && e.type==='assistant/message' && !e.data.interrupted);
 const source=events.length?events.map(e=>({seq:e.seq,role:'assistant',text:textOf(e.data.message?.content)})):assistant;
 const chunks=source.flatMap(message=>message.text.replace(/```[^\n]*\n[\s\S]*?```/g,'\n[code omitted from classification]\n').split(/\n\s*\n|\n(?=[-*] )/).map(text=>({...message,text:text.trim()})).filter(x=>x.text && x.text!=='[code omitted from classification]'));
 chunks.push(...conversation.filter(x=>x.role==='user'));
 const selected=chunks.length<=16?chunks:[...chunks.slice(0,8),...chunks.slice(-8)];
 const items=selected.map((x,index)=>({index,source:'event:'+x.seq,role:x.role,text:bounded(x.text,900),truncated:x.text.length>900}));
 const tokens=new Set(items.flatMap(x=>x.text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu)??[]));
 const knownMemory=snapshot.docs.filter(d=>d.kind==='markdown' && d.rel!=='changelog.md').map(doc=>{
  const passages=(doc.raw??'').split(/\n\s*\n/).map((text,index)=>({text,index,score:[...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu)??[])].filter(w=>tokens.has(w)).length})).filter(x=>x.score>0).sort((a,b)=>b.score-a.score);
  return {doc,score:passages[0]?.score??0,text:passages.slice(0,2).sort((a,b)=>a.index-b.index).map(x=>x.text).join('\n[passage boundary]\n')};
 }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).slice(0,3).map(({doc,text})=>({path:doc.rel,text:bounded(text,1200)}));
 return compactMemoryState({objective:session.state?.goalObjective,conversation,items,knownMemory,recentReminders:records.slice(0,4).map(x=>({source:x.source,reason:bounded(x.reason,300)})),truncated:chunks.length>16 || items.some(x=>x.truncated)});
}

export function groundAdvice(context, result) {
 if ((!['finding','UNSURE'].includes(result.decision)) || result.schemaVersion !== 2 || !Array.isArray(result.items)) return undefined;
 const seen = new Set();
 const items = result.items.filter(item => item && typeof item === 'object' && Number.isInteger(item.index) && context.items[item.index] && !seen.has(item.index) &&
  typeof item.probability === 'number' && Number.isFinite(item.probability) && item.probability >= 0 && item.probability <= 1 && seen.add(item.index))
  .map(item => ({source:context.items[item.index].source,excerpt:context.items[item.index].text,probability:item.probability}));
 return items.length || result.partial ? {schemaVersion:2,judge:result.judge ?? 'unknown',items,...(result.partial?{partial:true,pendingIndices:result.pendingIndices??[]}: {})} : undefined;
}

// These projections also guard explicit Judge calls, not only lifecycle adapters.
export function compactTaskState(state) {
 const conversation=(state.conversation ?? (state.recent ?? []).map(text=>({role:'user',text}))).filter(x=>['user','assistant'].includes(x.role));
 return fitPacket({objective:bounded(state.objective,600),conversation:conversation.slice(-4).map(x=>({...(Number.isInteger(x.seq)?{seq:x.seq}:{}),role:x.role,text:bounded(x.text,350)})),draft:bounded(state.draft,1400),candidates:(state.candidates??[]).slice(0,8).map(x=>bounded(x,120)),...(state.truncated?{truncated:true}:{})},5500);
}
export function compactMemoryState(state) {
 const raw=state.items?.length?state.items:[{source:'supplied-evidence',role:'assistant',text:state.evidence??''}];
 const items=raw.slice(0,16).map((x,index)=>({index,...(/^[\w:.-]{1,96}$/.test(String(x.source??''))?{source:x.source}:{}),role:['user','assistant','tool'].includes(x.role)?x.role:'assistant',text:bounded(x.text,220),...(x.truncated!==undefined || String(x.text??'').length>220?{truncated:Boolean(x.truncated || String(x.text??'').length>220)}:{})}));
 return fitPacket({objective:bounded(state.objective,400),conversation:(state.conversation??[]).slice(-2).map(x=>({...(Number.isInteger(x.seq)?{seq:x.seq}:{}),role:x.role,text:bounded(x.text,240)})),evidence:bounded(state.evidence ?? 'Review the current-turn source-linked items, preserving their stated scope and uncertainty.',400),items,knownMemory:(state.knownMemory??[]).slice(0,2).map(x=>({path:bounded(x.path,180),text:bounded(x.text,360)})),...(state.recentReminders?{recentReminders:state.recentReminders.slice(0,2).map(x=>({source:bounded(x.source,96),reason:bounded(x.reason,120)}))}:{}),...(state.truncated!==undefined || raw.length>16 || items.some(x=>x.truncated)?{truncated:Boolean(state.truncated || raw.length>16 || items.some(x=>x.truncated))}:{})},8000);
}

function fitPacket(packet, limit) {
 // JSON escaping can expand a quote-heavy excerpt beyond its plain-text cap.
 const fields=[[packet,'objective'],...(packet.draft!==undefined?[[packet,'draft']]:[])];
 for(const key of ['conversation','items','knownMemory'])for(const item of packet[key]??[])fields.push([item,'text']);
 for(let i=0;i<(packet.candidates??[]).length;i++)fields.push([packet.candidates,i]);
 while(JSON.stringify(packet).length>limit){
  fields.sort((a,b)=>String(b[0][b[1]]??'').length-String(a[0][a[1]]??'').length);
  const [object,key]=fields[0],length=String(object[key]??'').length;
  if(length<=64)throw new Error('Advisory packet metadata exceeds its bounded contract.');
  object[key]=bounded(object[key],Math.max(64,Math.floor(length*.8)));packet.truncated=true;
  if(Object.hasOwn(object,'truncated'))object.truncated=true;
 }
 return packet;
}

export function memoryDecisionPackets(state) {
 const compact=compactMemoryState(state);
 return compact.items.map(item=>fitPacket(compactMemoryState({...compact,items:[{...item,index:0}],evidence:item.text,conversation:compact.conversation.filter(x=>x.role==='user').slice(-1)}),4000));
}
