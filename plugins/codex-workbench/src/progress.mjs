import { writeFile, rename, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { applySessionProjectionEvent, buildSessionForecast, emptyWorkspaceProfile } from '../vendor/progress.js';
import { withSession, runtimeDir, sha } from './state.mjs';
import { bridgeCall } from './host-bridge.mjs';

export function reduce(state, type, data = {}, time = Date.now()) {
  state.progress = applySessionProjectionEvent(state.progress, { type, data, time, seq: ++state.seq }, task => {
    state.completedTasks = [...state.completedTasks, { ...task, steps: Math.max(1, task.consumedSteps), activeMs: task.consumedActiveMs }].slice(-80);
  });
}
export function forecast(state) {
  const now = Date.now(), profile = emptyWorkspaceProfile(state.project);
  profile.completedTasks = state.completedTasks;
  profile.stepDurationSamplesMs = state.progress.stepDurationSamplesMs;
  const value = buildSessionForecast(state.progress, { workspaceProfile: profile, machineTasks: [],
    running: state.progress.activeTurnStartAt !== null, backgroundActive: false,
    waitingForUser: state.progress.activeTurnStartAt === null, kiloSignals: null, now });
  // No DSH timing history is imported. These ranges are heuristic, not confidence intervals.
  const samples = state.progress.stepDurationSamplesMs.length;
  return { ...value, objective: state.progress.goalObjective, goalStatus: state.progress.goalPhase, session: state.sessionId, updatedAt: state.updatedAt ?? now,
    eta: samples < 5 || !value.hasTodos || value.completedCount === value.totalCount ? null : {
      lowMs: Math.round(value.liveRemainingMs * 0.5), highMs: Math.round(value.liveRemainingMs * 2), samples,
      basis: 'Heuristic range from observed Codex model requests and task updates; accuracy unvalidated.' },
    calibration: samples < 5 ? 'cold-start' : 'session-samples',
    completionBasis: 'Weighted reported task completion; task coverage depends on the declared plan.' };
}
const escape = x => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function renderCard(value) {
  const minutes = ms => Math.max(1, Math.round(ms / 60000));
  const eta = value.eta ? `${minutes(value.eta.lowMs)}–${minutes(value.eta.highMs)} min estimated` : value.completedCount === value.totalCount && value.totalCount ? 'Tasks complete' : 'Gathering timing samples';
  if (!value.totalCount) return '<!doctype html><html><meta charset="utf-8"><title>Task progress</title><p>No task plan recorded. The model must report its task plan before completion can be measured.</p></html>';
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="refresh" content="5"><meta name="viewport" content="width=device-width"><title>Task progress</title><style>
  :root{color-scheme:light dark;font:16px system-ui}body{max-width:760px;margin:48px auto;padding:24px}h1{font-size:24px}progress{width:100%;height:22px;accent-color:#378d79}.row{display:flex;justify-content:space-between;gap:20px}.muted{opacity:.65}li{padding:8px 0}small{display:block;margin-top:24px}</style>
  <h1>${escape(value.objective || 'Task progress')}</h1><div class="row"><strong>${value.completedCount}/${value.totalCount} tasks</strong><span>${Math.round(value.donePercent)}% complete</span></div><progress max="100" value="${value.donePercent}"></progress>
  <div class="row"><span>${escape(value.executionState)}</span><span>${escape(eta)}</span></div><ol>${value.tasks.map(t => `<li>${escape(t.status)}: ${escape(t.content ?? t.cleanText ?? t.title ?? t.key)}</li>`).join('')}</ol>
  <small class="muted">${escape(value.completionBasis)} ETA accuracy is unvalidated. Updated ${escape(new Date(value.updatedAt).toISOString())}. This local card refreshes every five seconds.</small></html>`;
}
export async function saveCard(root, session, value) {
  const path = join(await runtimeDir(root), sha(session) + '.html'), temp = path + '.' + randomUUID() + '.tmp';
  try { if ((await lstat(path)).isSymbolicLink()) throw new Error('Card cannot be a symlink.'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  await writeFile(temp, renderCard(value), { mode: 0o600, flag: 'wx' }); await rename(temp, path);
  return path;
}
export async function progress(root, args) {
    if (args.action === 'set') {
      if (!Array.isArray(args.tasks) || args.tasks.length > 100 || args.tasks.some(t => !t || typeof t.content !== 'string' || t.content.length > 1000 || !['pending', 'in_progress', 'completed'].includes(t.status))) throw new Error('Use at most 100 tasks with content and pending/in_progress/completed status.');
      if (args.objective !== undefined || args.goalStatus !== undefined) {
        if (args.goalStatus !== undefined && !['active','blocked','complete'].includes(args.goalStatus)) throw new Error('Use active, blocked or complete goalStatus.');
        const objective = args.objective ?? '';
        if (typeof objective !== 'string' || objective.length > 2000) throw new Error('Objective must be bounded text.');
      }
    } else if (args.action !== 'status') throw new Error('Use progress set or status.');
  const value = await bridgeCall(root, args.session, 'progress', { args });
  value.eta = value.totalCount && value.completedCount !== value.totalCount && value.totalSteps >= 5 ? {
    lowMs: Math.round(value.liveRemainingMs * 0.5), highMs: Math.round(value.liveRemainingMs * 2), samples: value.totalSteps,
    basis: 'Original calibrated forecast; accuracy must be measured from retained forecast error history.' } : null;
  value.completionBasis = 'Original DSH task-progress host, reducer and calibration; reported task coverage.';
  return { ...value, cardPath: await saveCard(root, args.session, value) };
}
