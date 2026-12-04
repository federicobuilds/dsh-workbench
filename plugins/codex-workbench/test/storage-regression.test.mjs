import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, stat, rm, readFile, realpath } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, relative } from 'node:path';
import { semantic, closeEngines } from '../src/engines.mjs';
import { apply } from '../vendor/semantic/index.mjs';
after(closeEngines);
const fakeFetch = async (_url, init) => ({ ok:true, json:async () => ({ data:JSON.parse(init.body).input.map((_,index)=>({index,embedding:Array.from({length:768},(_,i)=>i===0?1:0)})) }) });
async function fixture(t) {
 const root=await realpath(await mkdtemp(join(tmpdir(),'workbench-storage-')));
 await writeFile(join(root,'sample.py'),'def sample():\n    return 1\n');
 t.after(()=>rm(root,{recursive:true,force:true}));return root;
}
test('unchanged rebuild preserves the index inode and timestamp, changed source still refreshes',async t=>{
 const root=await fixture(t), indexRoot=await mkdtemp(join(tmpdir(),'workbench-index-'));
 t.after(()=>rm(indexRoot,{recursive:true,force:true}));
 const tools=new Map();const close=apply({get:key=>key==='tools'?{register(tool){tools.set(tool.name,tool);return ()=>{};}}:undefined},{indexRoot,fetch:fakeFetch,autoBuild:false,autoWatch:false});t.after(close);
 const build=()=>tools.get('dsh_index_workspace').execute({action:'build',root,watch:false},{});
 const first=await build();assert.equal(first.status,'ok');
 const before=await stat(first.indexPath);const contents=await readFile(first.indexPath);
 await new Promise(r=>setTimeout(r,30));
 const second=await build();assert.equal(second.embeddedFiles,0);
 const after=await stat(first.indexPath);
 assert.equal(after.ino,before.ino,'an unchanged rebuild must not create another upload snapshot');
 assert.equal(after.mtimeMs,before.mtimeMs);assert.equal(second.indexedAt,first.indexedAt);
 await writeFile(join(root,'sample.py'),'def sample():\n    return 2\n');
 const third=await build();assert.equal(third.embeddedFiles,1);
 assert.notDeepEqual(await readFile(first.indexPath),contents);
 const search=await tools.get('dsh_search_workspace').execute({root,query:'sample'},{});assert.equal(search.status,'ok');
});
test('Codex semantic cache defaults outside project and remains searchable',async t=>{
 const root=await fixture(t);t.after(closeEngines);
 const built=await semantic(root,{action:'build'},{fetch:fakeFetch});assert.equal(built.status,'ok');
 assert.ok(relative(join(homedir(),'.codex','workbench-cache','semantic'),built.indexPath).match(/^[a-f0-9]{32}\.jsonl$/),built.indexPath);
 t.after(()=>rm(built.indexPath,{force:true}));
 const found=await semantic(root,{action:'search',query:'sample'});assert.equal(found.status,'ok');
});

test('automatic watching still refreshes a changed source file',async t=>{
 const root=await fixture(t), indexRoot=await realpath(await mkdtemp(join(tmpdir(),'workbench-auto-index-')));
 t.after(()=>rm(indexRoot,{recursive:true,force:true}));
 const tools=new Map();const close=apply({get:key=>key==='tools'?{register(tool){tools.set(tool.name,tool);return ()=>{};}}:undefined},{indexRoot,fetch:fakeFetch,autoBuild:true,autoWatch:true});t.after(close);
 const first=await tools.get('dsh_index_workspace').execute({action:'build',root,watch:true},{});assert.equal(first.watching,true);
 await writeFile(join(root,'sample.py'),'def updated():\n    return 99\n');
 let updated=false;
 for(let i=0;i<40;i++) {
  await new Promise(r=>setTimeout(r,150));
  const header=JSON.parse((await readFile(first.indexPath,'utf8')).split('\n')[0]);
  if(header.indexedAt!==first.indexedAt){updated=true;break;}
 }
 assert.equal(updated,true,'watching must continue to refresh the local index');
 const found=await tools.get('dsh_search_workspace').execute({root,query:'updated'},{});assert.equal(found.status,'ok');
});

test('legacy project index migrates locally without changing its cloud source',async t=>{
 const root=await fixture(t), indexRoot=join(root,'.codex-workbench','semantic');
 const tools=new Map();const close=apply({get:key=>key==='tools'?{register(tool){tools.set(tool.name,tool);return ()=>{};}}:undefined},{indexRoot,fetch:fakeFetch,autoBuild:false,autoWatch:false});t.after(close);
 const first=await tools.get('dsh_index_workspace').execute({action:'build',root,watch:false},{});
 const before=await stat(first.indexPath);const content=await readFile(first.indexPath);
 const migrated=await semantic(root,{action:'status'},{fetch:fakeFetch});assert.equal(migrated.indexed,true);
 assert.notEqual(migrated.indexPath,first.indexPath);assert.deepEqual(await readFile(migrated.indexPath),content);
 assert.equal((await stat(first.indexPath)).ino,before.ino);
 t.after(()=>rm(migrated.indexPath,{force:true}));t.after(closeEngines);
});
