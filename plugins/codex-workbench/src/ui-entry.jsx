import React from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';

let Component, IndexComponent, indexInjection, dictionary;
const clientsReady = [];
window.__ModuleLoader__ = { load(module) {
  const plugin = module.factory(name => { if (name === 'react') return React; throw new Error('Unknown original client dependency.'); });
  const remote = {
    async $mount() {},
    async getStatus(_id, signal) { return indexRequest('getStatus', signal); },
    async rebuild(_id, signal) { return indexRequest('rebuild', signal); },
  };
  clientsReady.push(Promise.resolve(plugin.apply({
    get: key => key === 'remote' || key === 'remote.workspaceIndexUi' ? remote : undefined,
    effect: fn => fn(),
    locale: { register(_name, dictionaries) { dictionary = dictionaries[window.WORKBENCH_PANEL?.locale ?? navigator.language.split('-')[0]] ?? dictionaries.en; return () => {}; } },
    slots: { inject(_name, fn) { fn(); }, register(slot, component) {
      if (slot.id === 'workspace-index') { IndexComponent = component; indexInjection = slot.inject; }
      else Component = component;
      return () => {};
    } },
  })));
} };
await import('../vendor/task-progress/client.js');
await import('../vendor/semantic/client.js');
await Promise.all(clientsReady);
const config = window.WORKBENCH_PANEL;
async function indexRequest(action, signal) {
  const response = await fetch('/ui?token=' + config.token, { method: 'POST', signal,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project: config.project, session: config.session, action }) });
  if (!response.ok) throw new Error('Index host unavailable.'); return response.json();
}
const t = (key, values = {}) => String(dictionary[key] ?? key).replaceAll('DSH', 'Codex').replace(/\{(\w+)\}/g, (_all, name) => values[name] ?? `{${name}}`);

function OriginalProgressPanel() {
  const [snapshot, setSnapshot] = React.useState(null);
  React.useEffect(() => {
    let active = true, timer;
    const refresh = async () => {
      try {
        const url = '/snapshot?token=' + encodeURIComponent(config.token) + '&project=' + encodeURIComponent(config.project) + '&session=' + encodeURIComponent(config.session);
        const response = await fetch(url, { cache: 'no-store' }); if (!response.ok) throw new Error('Progress host unavailable.');
        const value = await response.json();
        if (value.application !== 'codex' || value.session !== config.session || value.project !== config.project) throw new Error('Data source does not match this Codex chat.');
        if (active) { setSnapshot(value); document.getElementById('status').textContent = value.hasTodos ? '' : 'No task plan recorded. The model must report its tasks before completion can be measured.'; }
      } catch (error) { if (active) document.getElementById('status').textContent = error.message; }
      if (active) timer = setTimeout(refresh, 1000);
    };
    refresh(); return () => { active = false; clearTimeout(timer); };
  }, []);
  if (!snapshot) return null;
  const sessionId = 'codex-' + config.session;
  const children = snapshot.children ?? [];
  const byId = Object.fromEntries(children.map(child => [child.id, child]));
  const statuses = new Map(children.map(child => [child.id, { running: child.status === 'running' }]));
  const capture = snapshot.memoryCapture ?? snapshot.memoryWorkflow?.capture;
  return React.createElement(React.Fragment, null,
    createPortal(React.createElement('section', { 'aria-label': 'Task plan' },
      React.createElement('p', { className: 'context-state' }, 'Source: Codex · Chat ' + snapshot.session),
      React.createElement('p', { className: 'context-state' }, 'Project: ' + snapshot.project),
      React.createElement('p', { className: 'context-state' }, 'Progress, timing and checks: Codex only. Project memory: shared with DSH and Kilo.'),
      React.createElement('p', { className: 'memory-state', role: 'status' }, snapshot.memoryWorkflow ?
        `Project memory: ${snapshot.memoryWorkflow.error ? 'save failed: ' + snapshot.memoryWorkflow.error :
          snapshot.memoryWorkflow.sessionOpenCount ? snapshot.memoryWorkflow.sessionOpenCount + ' pending save(s) for this chat' :
          snapshot.memoryWorkflow.verified ? 'validated' : 'publication needs attention'} · ${snapshot.memoryWorkflow.openCount ?? '?'} open project reminder(s)` :
        'Project memory: not checked in this session yet.'),
      React.createElement('p', {className:'memory-capture-state',role:'status'}, capture ?
        'Source capture: '+capture.status+' · '+capture.pending+' completed review(s) pending'+(capture.reason?' · '+capture.reason:'') :
        'Source capture: unverified. Publication validation does not establish capture coverage.'),
      React.createElement('p', { className: 'context-state' }, snapshot.judge ? 'Judge: ' + (snapshot.judge.judge ?? 'unavailable') + ' · ' + snapshot.judge.operation + ' · ' + (snapshot.judge.unavailable ? 'unavailable' : snapshot.judge.decision) : 'Judge: no result recorded for this chat yet.'),
      snapshot.nativeExitStatusObserved === false ? React.createElement('p', { className: 'context-state' }, 'Native shell hooks did not provide an exit status. Use explicit verification receipts for passing evidence.') : null,
      React.createElement('h2', null, snapshot.objective || 'Task plan'),
      React.createElement('p', { className: 'context-state' }, snapshot.goalStatus === 'blocked' ? 'Blocked' : snapshot.executionState),
      React.createElement('ol', null, snapshot.tasks.map(task => React.createElement('li', { key: task.key, 'data-status': task.status },
        React.createElement('span', { className: 'task-status' }, task.status === 'completed' ? 'Done' : task.status === 'in_progress' ? 'Working' : 'Pending'),
        ' ', task.cleanText, ' ', React.createElement('small', null, '[' + task.sizeTag + ']'))))), document.getElementById('context')),
    IndexComponent ? React.createElement(IndexComponent, indexInjection(sessionId)) : null,
    React.createElement(Component, {
    sessionId,
    useProjection: key => key === 'taskProgress' ? snapshot : key === 'todos' ? snapshot.tasks.map(task => ({ content: task.cleanText, status: task.status })) : key === 'goal' ? { goal: snapshot.objective ? { objective: snapshot.objective, phase: snapshot.goalStatus } : null } : null,
    useSession: selector => selector({ running: snapshot.executionState === 'working' }),
    useSessions: selector => selector({ byId }),
    useSessionStatus: selector => selector(statuses),
    t,
  }));
}
createRoot(document.getElementById('original')).render(React.createElement(OriginalProgressPanel));
