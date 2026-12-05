// Native source representation stays here. Runtime state contains locators/hashes,
// never message bodies. Complete records advance the byte cursor; partial appends wait.
import {open,lstat,realpath} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createZstdDecompress} from 'node:zlib';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {contained,sha} from './state.mjs';
import {redactText} from '../vendor/redaction.mjs';

export const questionReply = text => String(text??'').trimStart().startsWith('<send_user_message_question_reply>');
const instructionEnvelope = text => /^(?:<skill>|<environment_context>|<codex_internal_context|# AGENTS\.md instructions)/.test(String(text??'').trimStart());
export const privateSource = text => !questionReply(text)&&!instructionEnvelope(text)&&(/\b(?:read|audit|clean|organize|access|manage)\b[^.\n]{0,140}\b(?:personal\s+(?:account|inbox|email|mail)|inbox(?:es)?|Proton ?Mail|Outlook)\b|\b(?:email|mail)[ -](?:audit|cleanup|organization)\b|^\s*(?:read|open|update|write)[^.\n]{0,60}\b(?:personal diary|journal)\b/i.test(text??''));
export function safeEvidence(value){
 return redactText(String(value??'')).text
  .replace(/https:\/\/pass\.proton\.me\/secure-link\/\S+/g,'[REDACTED credential link]')
  .replace(/\b(authorization|proxy-authorization)\s*:\s*(?:bearer|basic)\s+\S+/gi,'$1: [REDACTED]')
  .replace(/\b((?:api|access|refresh|auth)[_-]?(?:key|token)|password|passwd|secret)\s*[=:]\s*["']?[^\s"',;]+/gi,'$1=[REDACTED]');
}
const content = p => (p.content??[]).filter(b=>['text','input_text','output_text'].includes(b.type)&&typeof b.text==='string').map(b=>b.text).join('\n');
const time = value => {const n=typeof value==='number'?value:Date.parse(value);return Number.isFinite(n)?n:Date.now();};
export async function validateSource(path,home){
 const location=resolve(path),roots=[join(home,'sessions'),join(home,'archived_sessions')];
 if(!roots.some(root=>contained(root,location)))throw Error('Transcript is outside Codex session roots');
 const st=await lstat(location);if(!st.isFile()||st.isSymbolicLink())throw Error('Transcript must be a regular source file');
 const canonical=await realpath(location);if(!roots.some(root=>contained(root,canonical)))throw Error('Transcript resolves outside session roots');
 return {path:canonical,stat:st};
}
function fold(row,start,end,state,root,session){
 const p=row.payload??{};
 if(row.type==='session_meta'&&!state.header){
  if((p.id??p.session_id)!==session)throw Error('Transcript session identity mismatch');
  state.header=true;state.cwd=p.cwd;
 }
 if(!state.header)throw Error('Transcript session header is missing');
 if(row.type==='event_msg'&&p.type==='task_started')state.current={id:p.turn_id,start,startedAt:time(row.timestamp),hash:sha(''),readOnly:false,private:false,maintenance:false};
 if(row.type==='turn_context'){
  if(p.cwd)state.cwd=p.cwd;
  if(p.turn_id&&state.current?.id!==p.turn_id)state.current={id:p.turn_id,start,startedAt:time(row.timestamp),hash:sha(''),readOnly:false,private:false,maintenance:false};
 }
 const t=state.current;
 if(row.type==='response_item'&&p.type==='message'&&t&&['user','assistant'].includes(p.role)){
  const body=content(p);
  if(p.role==='user'&&!instructionEnvelope(body)){
   t.readOnly ||= /\b(?:do not|don't|never)\s+(?:modify|change|write|edit)\s+(?:any\s+)?(?:files|project files|records)\b/i.test(body)&&!/\bexcept\s+(?:for\s+)?(?:project\s+)?memory\b/i.test(body);
   t.private ||= privateSource(body);
   t.maintenance ||= body.startsWith('Workbench memory completion:')||body.startsWith('This is an app-generated request for a suggested next user message.');
  }
  // Include all narrative, not just the final paragraph after a long command.
  t.hash=sha(t.hash+'\0'+p.role+'\0'+body);
 }
 if(row.type==='event_msg'&&['task_complete','task_aborted'].includes(p.type)&&t){
  if(p.turn_id&&p.turn_id!==t.id)throw Error('Completion does not match active source turn');
  const finalHash=typeof p.last_agent_message==='string'?sha(t.hash+'\0complete\0'+p.last_agent_message):t.hash;
  const owned=typeof state.cwd==='string'&&contained(root,resolve(state.cwd));
  t.completedAt=time(row.timestamp);
  return {...t,hash:finalHash,end,cwd:state.cwd,completedAt:time(row.timestamp),interrupted:p.type==='task_aborted',owned};
 }
 return null;
}

export async function scanCompletedSource(path,home,root,session,previous={},maxBytes=16*1024*1024){
 const source=await validateSource(path,home),compressed=path.endsWith('.zst');
 const state=structuredClone(previous),identity=String(source.stat.ino);
 if(state.identity!==identity||(!compressed&&source.stat.size<(state.offset??0))||(compressed&&state.size!==undefined&&source.stat.size!==state.size)||state.path!==source.path||(state.size===source.stat.size&&state.mtimeMs!==undefined&&state.mtimeMs!==source.stat.mtimeMs)){state.offset=0;state.header=false;state.current=null;state.path=source.path;state.identity=identity;}
 state.size=source.stat.size;state.mtimeMs=source.stat.mtimeMs;
 const completed=[];let consumed=0;
 const decorate=t=>({...t,sourcePath:source.path,sourceInode:identity,sourceSession:session,sourceIdentity:identity+':'+source.stat.size+':'+source.stat.mtimeMs});
 if(compressed){
  // Compressed files are immutable snapshots. Replay on replacement, skip unchanged.
  const fingerprint=identity+':'+source.stat.size+':'+source.stat.mtimeMs;
  if(state.compressed===fingerprint)return {state,completed,caughtUp:true};
  const resume=state.offset??0;let decodedOffset=0,caughtUp=true;
  const input=createReadStream(source.path),decoded=input.pipe(createZstdDecompress());input.on('error',e=>decoded.destroy(e));
  try{for await(const line of createInterface({input:decoded,crlfDelay:Infinity})){
   const start=decodedOffset;decodedOffset+=Buffer.byteLength(line)+1;
   if(decodedOffset<=resume)continue;
   if(start<resume)throw Error('Compressed source cursor no longer matches a record boundary');
   consumed+=decodedOffset-start;state.offset=decodedOffset;
   if(line.trim()){const t=fold(JSON.parse(line),start,decodedOffset,state,root,session);if(t)completed.push(decorate(t));}
   if(consumed>=maxBytes){caughtUp=false;break;}
  }}finally{input.destroy();decoded.destroy();}
  if(caughtUp)state.compressed=fingerprint;
  return {state,completed,caughtUp};
 }
 const file=await open(source.path,'r');
 try{
  let carry=Buffer.alloc(0),position=state.offset??0,lineStart=position;
  // Finish a record that crosses the scan budget. Native compaction records can
  // exceed 16 MB; restarting at the same line would otherwise stall forever.
  while(consumed<maxBytes||carry.length){
   const b=Buffer.alloc(256*1024),{bytesRead}=await file.read(b,0,b.length,position);if(!bytesRead)break;
   position+=bytesRead;consumed+=bytesRead;carry=Buffer.concat([carry,b.subarray(0,bytesRead)]);
   let n;while((n=carry.indexOf(10))>=0){const line=carry.subarray(0,n).toString('utf8');const end=lineStart+n+1;if(line.trim()){const t=fold(JSON.parse(line),lineStart,end,state,root,session);if(t)completed.push(decorate(t));}lineStart=end;carry=carry.subarray(n+1);state.offset=end;}
   if(carry.length>64*1024*1024)throw Error('Native source record exceeds supported 64 MB size');
  }
  return {state,completed,caughtUp:state.offset>=source.stat.size};
 }finally{await file.close();}
}

export async function sourceFindings(path,home,turn){
 path=turn.sourcePath??path;const source=turn.sourceSession?await validateSourceHeader(path,home,turn.sourceSession):await validateSource(path,home);
 if(turn.sourceInode&&String(source.stat.ino)!==turn.sourceInode)throw Error('Source file replaced before evidence review');
 const texts=[];let offset=0,rangeHash=sha('');
 const input=createReadStream(path,path.endsWith('.zst')?{}:{start:turn.start,end:turn.end-1}),stream=path.endsWith('.zst')?input.pipe(createZstdDecompress()):input;
 input.on('error',e=>stream!==input&&stream.destroy(e));
 try{for await(const line of createInterface({input:stream,crlfDelay:Infinity})){
  const start=offset;offset+=Buffer.byteLength(line)+1;if(path.endsWith('.zst')&&(start<turn.start||start>=turn.end))continue;
  if(!line.trim())continue;const row=JSON.parse(line),p=row.payload??{};
  if(row.type==='response_item'&&p.type==='message'&&['user','assistant'].includes(p.role)){const text=content(p);texts.push({role:p.role,text});rangeHash=sha(rangeHash+'\0'+p.role+'\0'+text);}
  if(row.type==='event_msg'&&['task_complete','task_aborted'].includes(p.type)&&typeof p.last_agent_message==='string')rangeHash=sha(rangeHash+'\0complete\0'+p.last_agent_message);
  if(row.type==='event_msg'&&p.type==='task_complete'&&typeof p.last_agent_message==='string'&&!texts.some(x=>x.text===p.last_agent_message))texts.push({role:'assistant',text:p.last_agent_message});
 }}catch(error){throw Error('Source range changed or is unreadable: '+error.message);}finally{input.destroy();if(stream!==input)stream.destroy();}
 if(turn.hash&&rangeHash!==turn.hash)throw Error('Source narrative revision changed before evidence review');
 const findings=[];
 for(const item of texts){
  if(instructionEnvelope(item.text)||/^::browser-complete\{[^\n]+\}\s*$/.test(item.text))continue;
  const narrative=safeEvidence(item.text).replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g,'\n[command body omitted]\n');
  for(const paragraph of narrative.split(/\n\s*\n/)){
   const text=paragraph.trim();if(!text||text==='[command body omitted]')continue;
   for(let i=0;i<text.length;i+=1600)findings.push({role:item.role,text:text.slice(i,i+1600)});
  }
 }
 if(!findings.length)throw Error('Completed source has no readable narrative');
 if(findings.length>2000||JSON.stringify(findings).length>2*1024*1024)throw Error('Source exceeds bounded recovery capacity; whole-turn review remains pending');
 return findings;
}

// Verify candidate identity before any narrative can enter recovery. Header reads
// are bounded and archives are decoded in memory without transcript copies.
export async function validateSourceHeader(path,home,session){
 const source=await validateSource(path,home);const input=createReadStream(source.path),stream=source.path.endsWith('.zst')?input.pipe(createZstdDecompress()):input;
 input.on('error',e=>stream!==input&&stream.destroy(e));let head=Buffer.alloc(0);
 try{for await(const chunk of stream){head=Buffer.concat([head,chunk]);const end=head.indexOf(10);if(end>=0){const row=JSON.parse(head.subarray(0,end).toString('utf8'));if(row.type!=='session_meta'||(row.payload?.id??row.payload?.session_id)!==session)throw Error('Transcript session identity mismatch');return {...source,header:row.payload};}if(head.length>256*1024)throw Error('Transcript header exceeds bounded recovery capacity');}throw Error('Transcript session header is incomplete');}
 finally{input.destroy();if(stream!==input)stream.destroy();}
}
