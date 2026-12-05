// Codex completion policy. Prose stays in the existing shared memory; this module
// owns only evidence settlement, bounded continuation and persisted recovery state.
import { loadMemoryEngine, readProjectReminders } from '../vendor/memory/memory.mjs';
import { projectReminders, documentsCovering, resolveReminder, recordMemoryEvent } from '../vendor/reminders/project-store.mjs';
import { presentReminder } from '../vendor/reminders/reminders.mjs';
import {resolveMemoryOwner} from './memory-routing.mjs';
import { withSession, sha } from './state.mjs';

export const MEMORY_CONTINUATION = 'Workbench memory completion:';
export const readOnlyRequest = text => /\b(?:do not|don't|never)\s+(?:modify|change|write|edit)\s+(?:any\s+)?(?:files|project files|records)\b/i.test(text) && !/\bexcept\s+(?:for\s+)?(?:project\s+)?memory\b/i.test(text);
// Codex currently delivers its composer-prediction control request through the
// prompt hook too. It explicitly disclaims user authorship; it is not project work.
export const nonUserControlPrompt = text => String(text).startsWith("This is an app-generated request for a suggested next user message. The user did not write this message.\n\nYour suggestion will appear in the user's empty message composer.");

export async function requireTurnReview(root, event) {
  if (!event.turn_id || event.memory_maintenance || String(event.prompt ?? '').startsWith(MEMORY_CONTINUATION) || nonUserControlPrompt(event.prompt ?? '') || event.stop_hook_active) return;
  const engine = await loadMemoryEngine();
  const owner = await resolveMemoryOwner(root, event.session_id, engine, AbortSignal.timeout(3000));
  if (!owner) return;
  const review = await withSession(root, event.session_id, state => {
    if (state.memoryCapture?.turn === event.turn_id) return state.memoryCapture;
    const user = state.nativeEvents?.findLast(e => e.type === 'user/message' && e.data.id === event.turn_id);
    state.memoryCapture = { turn: event.turn_id, source: user ? 'event:' + user.seq : 'turn:' + event.turn_id, lastActivityAt: 0 };
    return state.memoryCapture;
  });
  return recordMemoryEvent(owner, { sessionId: 'codex-' + event.session_id, source: review.source, category: 'review',
    reason: 'Review the whole completed turn: durable decisions, corrections, uncertainty, verification limits and operational constraints. Save source-linked findings, or dismiss with a specific reason if nothing new is durable.' }, [], engine);
}

export async function noteCaptureActivity(root, event) {
  if (event.hook_event_name !== 'PostToolUse') return;
  const input = event.tool_input ?? {}, body = JSON.stringify(input);
  // Memory authoring/publication is not new project investigation. Other tools
  // after a closed review conservatively require reviewing their new evidence.
  if (/workbench_(memory|reminders)$/.test(event.tool_name ?? '') ||
      /\.kilocode\/memory|memory\.readable|harness\/memory|workbench[^\n]*\/src\/(?:cli|engines|memory-workflow)\.mjs/.test(body)) return;
  const call = event.tool_use_id ?? sha(JSON.stringify([event.tool_name, input]));
  await withSession(root, event.session_id, state => {
    if (!state.memoryCapture || state.memoryCapture.lastCall === call || state.memoryMaintenance) return;
    state.memoryCapture.lastCall = call;
    state.memoryCapture.lastActivityAt = Date.now();
  });
}

async function refreshCaptureReview(root, session) {
  const capture = await withSession(root, session, state => state.memoryCapture);
  if (!capture?.lastActivityAt) return;
  const engine = await loadMemoryEngine();
  const owner = await resolveMemoryOwner(root, session, engine, AbortSignal.timeout(3000));
  if (!owner) return;
  const { records } = await readProjectReminders(owner);
  const row = records.find(r => r.sessionId === 'codex-' + session && r.source === capture.source);
  if (!row || row.status === 'open' || row.closedAt >= capture.lastActivityAt) return;
  const source = capture.source + ':after:' + capture.lastActivityAt;
  await recordMemoryEvent(owner, { sessionId: row.sessionId, source, category: 'review',
    reason: 'New tool evidence arrived after the prior memory review. Review its uncertainty, constraints and corrections before finishing; a previously saved marker does not cover later findings.' }, [], engine);
  await withSession(root, session, state => { if (state.memoryCapture?.source === capture.source) state.memoryCapture.source = source; });
}

export async function memoryCheckpoint(root, { session, settle = false, persist = false } = {}) {
  const engine = await loadMemoryEngine();
  const owner = await resolveMemoryOwner(root, session, engine, AbortSignal.timeout(3000));
  if (!owner) return { enabled: false, openCount: 0, sessionOpenCount: 0, reminders: [] };
  let snapshot = await engine.buildMemorySnapshot(owner);
  let validation = engine.validateSnapshot(snapshot);
  let rows = await projectReminders(owner, 'list', snapshot.projectId);
  const settled = [];
  if (settle && validation.complete) {
    for (const row of rows) {
      const coverage = documentsCovering(snapshot, row.sessionId, row.source);
      const doc = snapshot.docs.find(doc => coverage.has(doc.id) && doc.sha256 !== row.documentHashes[doc.id]);
      if (!doc || snapshot.sourceHash === row.baselineRevision) continue;
      // resolveReminder rechecks current disk state, including publication and
      // the exact source marker, before its conflict-safe shared-store write.
      settled.push(await resolveReminder(owner, { id: row.id, selector: doc.rel,
        reason: 'Recorded this source in changed shared memory; explanations and publication validate.' }));
    }
    snapshot = await engine.buildMemorySnapshot(owner);
    validation = engine.validateSnapshot(snapshot);
    rows = await projectReminders(owner, 'list', snapshot.projectId);
  }
  const own = session ? rows.filter(row => row.sessionId === 'codex-' + session) : rows;
  const value = { enabled: true, project: owner, revision: snapshot.sourceHash, verified: validation.complete,
    pendingValidation: validation.missingCount, openCount: rows.length, sessionOpenCount: own.length,
    reminders: own.map(presentReminder), settled: settled.map(row => row.id) };
  if (session && persist) await withSession(root, session, state => { state.memoryWorkflow = {
    ...(state.memoryWorkflow?.capture ? {capture:state.memoryWorkflow.capture} : {}),
    checkedAt: Date.now(), revision: value.revision, verified: value.verified,
    openCount: value.openCount, sessionOpenCount: value.sessionOpenCount,
    pendingValidation: value.pendingValidation,
  }; if (!own.length && state.memoryGate) state.memoryGate.pending = false; });
  return value;
}

export function memoryInstructions(value) {
  if (!value.enabled) return '';
  const examples = value.reminders.slice(0, 5).map(row => `${row.id}: ${row.reason} Source: ${row.evidence}` + (row.advice?.partial ? '\nClef did not score every finding; review the complete turn and the unscored candidates.' : '') + (row.advice?.items?.length ? '\nClef source-linked review suggestions (advisory; verify before saving): ' + row.advice.items.slice(0, 3).map(item => `${item.source}: ${item.excerpt.slice(0, 450)}`).join('\n') : '')).join('\n');
  return `Shared memory save workflow: ${value.openCount} open project reminder(s), ${value.sessionOpenCount} for this Codex chat. ` +
    'After significant decisions, corrections and verified outcomes, update the owning .kilocode/memory topic, INDEX and changelog. ' +
    'Every ordinary turn requires a whole-turn review, independently of the Judge. Perform it after the investigation, not at startup. Unknown recovery status, untested restores and capacity limits are durable findings even when no fix succeeded. An explicitly unverified status is not an unsupported claim. Review all findings above long command blocks, not just the end of the reply. ' +
    'Read source evidence first; do not save guesses, secrets or transient progress. Include the exact <!-- memory-evidence: SOURCE --> marker in the relevant topic. ' +
    'Update affected memory.readable.json explanations and hashes, then build and validate with the existing renderer using the absolute project root. ' +
    'Call workbench_memory action publish to validate and automatically resolve covered reminders. Dismiss only duplicates or non-durable items with a specific evidence-based reason. ' +
    'For routine status or recall with no new durable finding, close the review using reminder metadata only; do not edit Markdown or save transient counters. A status question alone is not a prohibition on that already-authorized bookkeeping. ' +
    'Checkpoint is read-only. For an explicitly read-only task, do not publish or close reminders; leave review pending for the next authorized write task without asking to widen scope. ' +
    'Save without waiting for a user reminder. Preserve concurrent DSH/Kilo edits. Unfinished saves survive restart.\n' + examples;
}

export async function memoryStop(root, event) {
  let value;
  const originalTask = await withSession(root, event.session_id, state => String(state.lastPrompt ?? '').slice(0, 1200));
  if (nonUserControlPrompt(originalTask)) return {};
  // A maintenance policy cannot widen an explicit read-only user task. Keep any
  // review pending for the next authorized write task instead of asking to waive it.
  const readOnly = readOnlyRequest(originalTask);
  try {
    if (!readOnly && !event.stop_hook_active) {
      await requireTurnReview(root, event);
      await refreshCaptureReview(root, event.session_id);
    }
    value = await memoryCheckpoint(root, { session: event.session_id, settle: !readOnly, persist: true });
  }
  catch (error) {
    await withSession(root, event.session_id, state => { state.memoryWorkflow = { ...state.memoryWorkflow, error: String(error.message).slice(0, 300), checkedAt: Date.now() }; });
    return { systemMessage: 'Shared memory save remains unverified: ' + String(error.message).slice(0, 300) + '. Retry on resume; do not claim memory is current.' };
  }
  if (readOnly || !value.enabled || !value.sessionOpenCount) return {};
  const signature = sha(JSON.stringify(value.reminders.map(row => row.id).sort()));
  const retry = await withSession(root, event.session_id, state => {
    const prior = state.memoryGate;
    const attempts = prior?.signature === signature ? prior.attempts : 0;
    // One automatic continuation per ordinary turn, at most two for unchanged
    // evidence across a resumed hook. A failed publication must not trap Codex.
    const block = !event.stop_hook_active && attempts < 2;
    state.memoryGate = { signature, attempts: attempts + (block ? 1 : 0), pending: true, updatedAt: Date.now() };
    return block;
  });
  if (!retry) return { systemMessage: `Shared memory is still pending for ${value.sessionOpenCount} item(s). Automatic save continuation exhausted; resume must retry or explain the concrete blocker. No reminder was silently cleared.` };
  return { decision: 'block', reason: MEMORY_CONTINUATION + '\n' + memoryInstructions(value) +
    '\nOriginal user task for context: ' + originalTask +
    '\nComplete this save cycle before the final answer. If publication or source verification is blocked, retain pending state and report the exact failure. Do not repeat completed implementation work. Then answer the original user task fully, restating its substantive result. Do not replace the requested answer with memory bookkeeping.' };
}
