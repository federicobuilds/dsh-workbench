import {readFile,writeFile} from 'node:fs/promises';
import {compactTaskState,compactMemoryState,memoryDecisionPackets} from '../vendor/judge/context.mjs';
const cases=JSON.parse(await readFile(process.argv[2],'utf8'));
await writeFile(process.argv[3],JSON.stringify(cases.map(c=>({...c,state:(c.operation==='task-organization'?compactTaskState:compactMemoryState)(c.state),...(c.operation==='memory-reminder'?{decisionPackets:memoryDecisionPackets(c.state)}:{})})),null,2)+'\n');
