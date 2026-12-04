import { bridgeCall, closeBridge } from '../src/host-bridge.mjs';
import { projectRoot } from '../src/state.mjs';
const [project, session] = process.argv.slice(2);
try {
  const root = await projectRoot(project);
  const snapshot = await bridgeCall(root, session, 'snapshot');
  console.log(JSON.stringify({ previewURL: snapshot.previewURL, tasks: snapshot.totalCount, originalHost: true }));
  process.stdin.resume();
  const close = async () => { await closeBridge(); process.exit(0); };
  process.on('SIGINT', close); process.on('SIGTERM', close); process.stdin.on('end', close);
} catch (error) { console.error(error.message); process.exitCode = 1; }
