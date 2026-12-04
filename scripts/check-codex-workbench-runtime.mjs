#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
const run = promisify(execFile);
const plugin = resolve(process.argv[2] ?? 'plugins/codex-workbench');
const temp = await mkdtemp('/private/tmp/codex-runtime-contract-'), project = join(temp,'project');
const session = 'native-contract', env = { ...process.env, WORKBENCH_RUNTIME_DIR: join(temp,'runtime'), PLUGIN_DATA: join(temp,'plugin-data') };
delete env.WORKBENCH_PROJECT_ROOT;
let child, closed;
function start() {
  child = spawn(process.execPath,[join(plugin,'src/server.mjs')],{env,stdio:['pipe','pipe','pipe']});
  closed = new Promise(resolve => child.on('close', resolve));
  const waiting = new Map(); let seq=0;
  child.stderr.on('data',()=>{});
  createInterface({input:child.stdout}).on('line',line=>{ const value=JSON.parse(line); const pending=waiting.get(value.id); if(pending){ waiting.delete(value.id); value.error ? pending.reject(new Error(value.error.message)) : pending.resolve(value.result); } });
  return (method,params) => new Promise((resolve,reject)=>{ const id=++seq; waiting.set(id,{resolve,reject}); child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n'); });
}
async function stop() { child.stdin.end(); await closed; }
async function hook(event) {
  const hook = spawn(process.execPath,[join(plugin,'src/hook.mjs')],{env,stdio:['pipe','pipe','pipe']});
  let out='';hook.stdout.on('data',b=>out+=b);hook.stderr.on('data',()=>{});
  const done=new Promise((resolve,reject)=>hook.on('close',code=>code===0?resolve():reject(new Error('Hook failed'))));
  hook.stdin.end(JSON.stringify({cwd:project,session_id:session,...event}));await done;return out.trim()?JSON.parse(out):{};
}
try {
  await mkdir(join(project,'.kilocode/memory'),{recursive:true});
  await writeFile(join(project,'.kilocode/memory/INDEX.md'),'# Runtime fixture\n');
  await mkdir(join(project,'.codex-workbench'));
  await writeFile(join(project,'.codex-workbench/config.json'),JSON.stringify({semantic:false,judge:false,memory:false,checks:{unit:{command:'npm test',files:['input.js'],coverage:'fixture'}}}));
  await writeFile(join(project,'input.js'),'export const input = 1;\n');
  await writeFile(join(project,'package.json'),JSON.stringify({scripts:{test:'node -e "process.exit(0)"'}}));
  let request=start();
  const initialized=await request('initialize',{});assert.equal(initialized.serverInfo.version,'0.2.0');
  assert.equal((await request('tools/list')).tools.length,9);
  async function call(name,args) { const result=await request('tools/call',{name,arguments:{project,...args}});assert.ok(!result.isError,JSON.stringify(result));return JSON.parse(result.content[0].text); }
  const first=await call('workbench_progress',{session,action:'set',objective:'Verify native Codex hook correlation and restart persistence',tasks:[{content:'Native fixture check [S]',status:'in_progress'}]});
  assert.equal(first.application,'codex');
  const native={tool_name:'exec_command',tool_use_id:'fixture-execution',tool_input:{cmd:'npm test',workdir:project}};
  assert.equal((await hook({...native,hook_event_name:'PreToolUse'})).hookSpecificOutput.permissionDecision,'deny');
  const decision=await call('workbench_check',{session,target:'unit',purpose:'Verify the native fixture'});assert.equal(decision.status,'run');
  assert.notEqual((await hook({...native,hook_event_name:'PreToolUse'})).hookSpecificOutput?.permissionDecision,'deny');
  const executed=await run('npm',['test'],{cwd:project,env});
  await hook({...native,hook_event_name:'PostToolUse',tool_response:{exit_code:0,output:executed.stdout}});
  const stored=JSON.parse(await readFile(join(env.WORKBENCH_RUNTIME_DIR,'codex/original-host.json'),'utf8'));
  assert.equal(stored.application,'codex');
  const proofs=Object.values(stored.domains.dsh_verification.latest);assert.equal(proofs.length,1);assert.equal(proofs[0].status,'pass');assert.equal(proofs[0].sessionId,'codex-'+session);
  const before=JSON.parse(await readFile(join(env.WORKBENCH_RUNTIME_DIR,'host-bridge.json'),'utf8'));
  await stop();request=start();await request('initialize',{});
  const resumed=await call('workbench_progress',{session,action:'status'});
  assert.equal(resumed.totalCount,1);assert.equal(resumed.objective,first.objective);assert.equal(resumed.application,'codex');
  const after=JSON.parse(await readFile(join(env.WORKBENCH_RUNTIME_DIR,'host-bridge.json'),'utf8'));
  assert.equal(after.application,'codex');assert.equal(after.port,before.port);assert.equal(after.token,before.token);
  await hook({hook_event_name:'UserPromptSubmit',turn_id:'resumed',prompt:'Continue verifying this exact Codex fixture task'});
  console.log(JSON.stringify({version:initialized.serverInfo.version,tools:9,application:'codex',separateHookProcesses:true,nativeFixtureExit:0,ledgerProof:'pass',restartPreservedPlan:true,restartPreservedEndpoint:true,realAppHookTrustVerified:false}));
} finally {if(child && child.exitCode===null)await stop();await rm(temp,{recursive:true,force:true});}
