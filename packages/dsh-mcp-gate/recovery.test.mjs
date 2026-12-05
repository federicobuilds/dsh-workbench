import test from 'node:test';
import assert from 'node:assert/strict';
import { applyGates as standalone } from './gates-core.mjs';
import { applyGates as bundled } from '../dsh-governance/gates-core.mjs';

const success = text => ({ isError:false, value:{kind:'foreground',exitCode:0,signal:null,timedOut:false,aborted:false,stdout:{text,truncated:false},stderr:{truncated:false}} });
async function fixture(apply){
 const hooks=new Map();let guard;
 const ctx={get:name=>name==='tools'?{guard(fn){guard=fn;return()=>{};},register(){return()=>{};}}:undefined,on(name,fn){hooks.set(name,fn);return()=>{};}};
 await apply(ctx);const agent={session:{id:'synthetic-mcp-recovery'}};
 return {call:command=>guard({name:'bash',arguments:{command},agent}),result:(command,result)=>hooks.get('tools/result')({name:'bash',arguments:{command},agent},result),skill:()=>hooks.get('tools/result')({name:'skill',arguments:{name:'mcp-router'},agent},{isError:false}),ask:text=>hooks.get('agent/pre-step')({agent,messages:[{role:'user',source:{kind:'user'},content:[{type:'text',text}]}]},()=>{})};
}
for(const [name,apply] of [['standalone',standalone],['bundled',bundled]]){
 test(name+': each refusal gives the next exact prerequisite and returns to the original operation',async()=>{
  const f=await fixture(apply);const command='mcp2cli @fixture search';
  assert.match(f.call(command),/Next step:.*mcp-router/);
  f.skill();assert.match(f.call(command),/Next step:.*`mcp2cli @fixture --list`/);
  f.result('mcp2cli @fixture --list',success('Complete synthetic tool catalog'));
  assert.match(f.call(command),/Next step:.*`mcp2cli @fixture search --help`/);
  assert.match(f.call(command),/original.*task|original.*operation/i);
  f.result('mcp2cli @fixture search --help',success('Complete synthetic search schema'));
  assert.equal(f.call(command),undefined);
 });
 test(name+': failed discovery explains its real cause, then successful recovery clears it',async()=>{
  const f=await fixture(apply);f.skill();
  f.result('mcp2cli @fixture --list --head 5',success('partial synthetic catalog'));
  assert.match(f.call('mcp2cli @fixture search'),/Previous discovery.*(?:filtered|--head)/);
  f.result('mcp2cli @fixture --list',success('Complete synthetic tool catalog'));
  const failed=success('ignored');failed.value.exitCode=1;
  f.result('mcp2cli @fixture search --help',failed);
  assert.match(f.call('mcp2cli @fixture search'),/Previous discovery.*exit.*1/);
  const truncated=success('partial synthetic schema');truncated.value.stdout.truncated=true;
  f.result('mcp2cli @fixture search --help',truncated);
  assert.match(f.call('mcp2cli @fixture search'),/Previous discovery.*truncat/);
  f.result('mcp2cli @fixture search --help',success('Complete synthetic search schema'));
  assert.equal(f.call('mcp2cli @fixture search'),undefined);
 });
 test(name+': recovery feedback never echoes arguments or backend output',async()=>{
  const f=await fixture(apply);f.skill();
  f.result('mcp2cli @fixture --list',success('Error executing tool catalog: SYNTHETIC_PRIVATE_OUTPUT'));
  const feedback=f.call("mcp2cli @fixture search --query 'SYNTHETIC_PRIVATE_ARGUMENT'");
  assert.match(feedback,/backend returned an error/);
  assert.doesNotMatch(feedback,/SYNTHETIC_PRIVATE/);
  assert.match(feedback,/Next step: run `mcp2cli @fixture --list`/);
 });
 test(name+': syntax and permission feedback prevent unrelated detours',async()=>{
  const f=await fixture(apply);
  const denied=f.call('env PYTHONIOENCODING=utf-8 mcp2cli @fixture --list > /tmp/catalog');
  assert.match(denied,/Next step:/);
  assert.match(denied,/same.*(?:operation|server)|original.*(?:operation|task)/i);
  assert.match(denied,/not.*(?:inspect|edit).*guard|not.*switch.*server/i);
  f.skill();f.result('mcp2cli @fixture --list',success('catalog'));f.result('mcp2cli @fixture rebuild-index --help',success('schema'));
  const permission=f.call('mcp2cli @fixture rebuild-index');
  assert.match(permission,/authorization|approval/i);
  assert.match(permission,/@fixture rebuild-index/);
  assert.match(permission,/not.*discovery/i);
  await f.ask('run mcp2cli @fixture rebuild-index');assert.equal(f.call('mcp2cli @fixture rebuild-index'),undefined);
 });
}
