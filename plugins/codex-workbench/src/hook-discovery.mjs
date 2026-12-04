import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// Uses the same read-only protocol method as Codex Settings. No thread is opened.
export async function discoverHooks(cwd, codexHome) {
  return new Promise((resolveResult, reject) => {
    const child = spawn('codex', ['app-server', '--stdio'], { cwd, stdio: ['pipe','pipe','pipe'],
      env: { ...process.env, ...(codexHome ? { CODEX_HOME: codexHome } : {}) } });
    let settled = false;
    const finish = (error, value) => {
      if (settled) return; settled = true; clearTimeout(timer);
      child.stdin.end(); child.kill();
      error ? reject(error) : resolveResult(value);
    };
    const timer = setTimeout(() => finish(new Error('Codex hook discovery timed out.')), 20000);
    child.on('error', error => finish(error)); child.stderr.on('data', () => {});
    child.on('close', () => { if (!settled) finish(new Error('Codex closed before listing hooks.')); });
    const send = value => child.stdin.write(JSON.stringify(value) + '\n');
    createInterface({ input: child.stdout }).on('line', line => {
      let message; try { message = JSON.parse(line); } catch { return; }
      if (message.id === 1) {
        if (message.error) { finish(new Error(message.error.message)); return; }
        send({ method: 'initialized' });
        send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } });
      }
      if (message.id === 2) {
        if (message.error) finish(new Error(message.error.message));
        else finish(null, message.result.data);
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'workbench-hook-discovery', version: '0.1.1' }, capabilities: { experimentalApi: true } } });
  });
}
