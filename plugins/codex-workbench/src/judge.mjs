import { compactTaskState, compactMemoryState, memoryDecisionPackets } from '../vendor/judge/context.mjs';
import { createOriginalJudge } from '../vendor/judge/runner.mjs';
import { redactText } from '../vendor/redaction.mjs';

// Original runner and decision functions. Provider/interpreter configuration remains
// operator-owned; hosted inference is never authorized by this adapter.
const runner = createOriginalJudge({ authorizeOperation: scope => !scope.external });
export async function decideOriginal(input, { signal, timeoutMs = input.operation === 'memory-reminder' ? 70000 : 45000 } = {}) {
  const requestSignal=signal ? AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  const state = projectDecisionState(input.operation, input.state);
  const body = JSON.stringify(state ?? '');
  if (body.length > 32768) throw new Error('Judge state exceeds its bounded evidence limit.');
  const prepared={ ...input, family: input.family ?? 'simple', state: JSON.parse(redactText(body).text) };
  return runPreparedDecision(prepared, args=>runner.decide(args, {signal:requestSignal}), {signal:requestSignal});
}

export function projectDecisionState(operation, value) {
 if (!['task-organization','memory-reminder'].includes(operation)) return value;
 let state=value;
 if (typeof state==='string') {
  try { state=JSON.parse(state); } catch { throw new Error('Advisory Judge state must be a structured JSON object.'); }
 }
 if (!state || typeof state!=='object' || Array.isArray(state)) throw new Error('Advisory Judge state must be a structured JSON object.');
 return operation==='task-organization'?compactTaskState(state):compactMemoryState(state);
}

export async function runPreparedDecision(input, execute, {signal}={}) {
 if(input.operation!=='memory-reminder')return execute(input);
 const packets=memoryDecisionPackets(input.state),items=[],pendingIndices=[],p={};let backend={};
 for(let index=0;index<packets.length;index++){
  if(signal?.aborted){pendingIndices.push(...packets.slice(index).map((_,offset)=>index+offset));break;}
  let result;
  try{result=await execute({...input,state:packets[index]});}catch{result={unavailable:true};}
  for(const key of ['judge','model','preferredJudge'])if(result[key])backend[key]=result[key];
  if(result.unavailable || !['finding','none'].includes(result.decision) || result.schemaVersion!==2){pendingIndices.push(index);continue;}
  const probability=result.p?.retain_0;
  if(typeof probability!=='number' || !Number.isFinite(probability) || probability<0 || probability>1){pendingIndices.push(index);continue;}
  p['retain_'+index]=probability;
  if(result.decision==='finding' && result.items?.some(item=>item?.index===0 && Number.isFinite(item.probability)))items.push({index,probability});
 }
 return {decision:items.length?'finding':pendingIndices.length?'UNSURE':'none',schemaVersion:2,items,p,...backend,
  ...(pendingIndices.length?{partial:true,pendingIndices,why:'Some findings were not scored within the shared budget. The lead must review them.'}:{}),permissionGranted:false};
}
