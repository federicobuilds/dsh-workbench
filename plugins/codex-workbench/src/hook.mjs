import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverProject, configFor, withSession, sha } from './state.mjs';
import { reduce, forecast, saveCard } from './progress.mjs';
import { reminders, memory, judge, memoryProject } from './engines.mjs';
import { taskContext, memoryContext, groundAdvice } from '../vendor/judge/context.mjs';
import { projectReminders } from '../vendor/reminders/project-store.mjs';
import { memorySignal } from '../vendor/reminders/reminders.mjs';
import { verificationStatus } from './verification.mjs';
import { redactText } from '../vendor/redaction.mjs';
import { pathToFileURL } from 'node:url';
import { loadMemoryEngine } from '../vendor/memory/memory.mjs';
import { forwardNativeEvent, bridgeCall } from './host-bridge.mjs';
import { requiresCheck, resourceCheckpoint } from './native-events.mjs';
import { memoryCheckpoint, memoryInstructions, memoryStop, requireTurnReview, noteCaptureActivity, MEMORY_CONTINUATION } from './memory-workflow.mjs';
import {observeMemorySource,reconcileMemorySources,memoryRecoveryContext} from './memory-reconciliation.mjs';
import {questionReply} from './completed-turns.mjs';
import {ensureAppMemoryService} from './memory-service.mjs';

const context = (event, text) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text.slice(0, 6000) } });
export async function ingest(event, dependencies = {}) {
  if (process.env.WORKBENCH_MEMORY_MAINTENANCE === '1') return {};
  if (!event || typeof event !== 'object' || ((event.agent_id || event.agent_type) && !['SubagentStart','SubagentStop'].includes(event.hook_event_name))) return {};
  const root = await discoverProject(event.cwd), config = await configFor(root), id = event.session_id, kind = event.hook_event_name;
  const allowed = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreModelRequest', 'PostModelRequest', 'Stop', 'Interrupt', 'SessionEnd', 'SubagentStart','SubagentStop'];
  if (!allowed.includes(kind)) return {};
  let recovery = '';
  if (config.memory && !Object.keys(dependencies).length && event.transcript_path) {
    await observeMemorySource(root, event);
    await ensureAppMemoryService();
    if (['SessionStart','UserPromptSubmit','PostToolUse','SessionEnd','Stop'].includes(kind)) {
      await reconcileMemorySources(root,id);
      recovery = await memoryRecoveryContext(root,id);
    }
  }
  const recovered = output => recovery && ['SessionStart','UserPromptSubmit','PostToolUse'].includes(kind) ? {
    ...output, hookSpecificOutput: {...output.hookSpecificOutput,hookEventName:kind,additionalContext:[output.hookSpecificOutput?.additionalContext,recovery].filter(Boolean).join('\n').slice(0,12000)}
  } : output;
  if (!Object.keys(dependencies).length) {
    // Policy executes in this fresh hook process too, so an already-running MCP
    // host cannot keep the old advisory-only Stop behavior after installation.
    // Internal save continuations carry no new task evidence for the old Judge.
    const maintenance = kind === 'UserPromptSubmit' && String(event.prompt ?? '').startsWith(MEMORY_CONTINUATION);
    const bridgeEvent = maintenance ? { ...event, prompt: '', memory_maintenance: true } :
      kind === 'Stop' && event.stop_hook_active ? { ...event, last_assistant_message: null } : event;
    const forwarded = await forwardNativeEvent(root, bridgeEvent);
    if (forwarded) {
      const { snapshot: _snapshot, ...output } = forwarded;
      if (maintenance) await withSession(root, id, state => { state.memoryMaintenance = true; });
      if (config.memory && kind === 'UserPromptSubmit' && !maintenance) await requireTurnReview(root, event);
      if (config.memory && kind === 'PostToolUse') await noteCaptureActivity(root, event);
      if (config.memory && kind === 'Stop' && !output.decision && !output.systemMessage) {
        await bridgeCall(root, id, 'invoke', { name: 'memory_reminders', args: { action: 'list' } }).catch(() => {});
        return { ...output, ...await memoryStop(root, event) };
      }
      if (config.memory && ['SessionStart','UserPromptSubmit'].includes(kind)) {
        try {
          const text = memoryInstructions(await memoryCheckpoint(root, { session: id, persist: true }));
          if (text) return recovered(context(kind, [output.hookSpecificOutput?.additionalContext ?? '', text].join('\n')));
        } catch (error) { return { ...output, systemMessage: 'Shared memory recovery unavailable: ' + error.message }; }
      }
      return recovered(output);
    }
    if (kind === 'PreToolUse' && config.verification && requiresCheck(event)) return {
      hookSpecificOutput: { hookEventName: kind, permissionDecision: 'deny', permissionDecisionReason: 'Verification host is not connected. Call workbench_check for this exact command and workspace before running the check.' },
    };
    if (kind === 'PreToolUse' && config.verification) {
      const reason = resourceCheckpoint(event);
      if (reason) return { hookSpecificOutput: { hookEventName: kind, permissionDecision: 'deny', permissionDecisionReason: reason + ' Connect the Workbench host through workbench_resource before retrying.' } };
    }
  }
  // Stable event IDs deduplicate model/tool events. Prompts need a turn ID, not prompt text alone.
  const identity = event.tool_use_id ?? (kind.includes('ModelRequest') ? event.request_id : event.turn_id);
  const key = identity ? sha(JSON.stringify([kind, identity, kind === 'UserPromptSubmit' ? event.prompt : '', kind === 'Stop' ? Boolean(event.stop_hook_active) : false])) : null;
  const result = await withSession(root, id, state => {
    if (key && state.seen.includes(key)) return { duplicate: true };
    if (key) state.seen = [...state.seen, key].slice(-500);
    if (kind === 'UserPromptSubmit') {
      state.memoryMaintenance = String(event.prompt ?? '').startsWith(MEMORY_CONTINUATION);
      if (!state.memoryMaintenance) state.memoryGate = null;
      if (config.progress) {
        const previous = state.progress;
        reduce(state, 'turn/start');
        // Codex keeps the last reported plan until an explicit plan replacement.
        state.progress.tasks = previous.tasks;
        state.progress.initialTaskCount = previous.initialTaskCount;
      }
      state.lastPrompt = redactText(String(event.prompt ?? '')).text.slice(0, 6000);
      if (!state.progress.goalObjective && state.lastPrompt.trim().split(/\s+/).length >= 6) {
        reduce(state, 'goal/change', { kind: 'goal/change', operation: 'set', goal: { id: 'observed-task', objective: state.lastPrompt.slice(0,1200), phase: 'active' } });
        state.objectiveCapturedAtTurn = event.turn_id;
      }
    }
    if (config.progress) {
      if (kind === 'PreModelRequest') reduce(state, 'step/start');
      if (kind === 'PostModelRequest') reduce(state, 'step/end');
      if (kind === 'PreToolUse') reduce(state, 'tool/call', { callId: event.tool_use_id, name: event.tool_name });
      if (kind === 'PostToolUse') {
        reduce(state, 'tool/result', { message: { toolCallId: event.tool_use_id, isError: event.tool_response?.isError === true } });
        // A successful native plan update can supply the progress plan without an extra tool call.
        const plan = event.tool_input?.plan;
        if (/(^|__)update_plan$/.test(event.tool_name ?? '') && !event.tool_response?.isError && Array.isArray(plan)) {
          reduce(state, 'todo/write', { todos: plan.slice(0,100).map(t => ({ content: String(t.step ?? '').slice(0,1000), status: t.status })) });
          if (!state.progress.goalObjective) reduce(state, 'goal/change', { kind: 'goal/change', operation: 'set', goal: { id: 'observed-plan', objective: plan.map(t => t.step).join('; ').slice(0,1200), phase: 'active' } });
        }
      }
      if (['Stop', 'Interrupt', 'SessionEnd'].includes(kind)) reduce(state, 'turn/end');
    }
    if (!state.memoryMaintenance && !event.stop_hook_active) {
      const native = kind === 'UserPromptSubmit' ? { type: 'user/message', data: { id: event.turn_id, source: {kind:'user'}, content:[{type:'text',text:state.lastPrompt}] } } :
        kind === 'Stop' && event.last_assistant_message ? { type:'assistant/message', data:{message:{content:[{type:'text',text:redactText(String(event.last_assistant_message)).text}]}} } : null;
      if (native) state.nativeEvents = [...state.nativeEvents ?? [], {...native,seq:++state.seq,time:Date.now()}].slice(-80);
    }
    state.updatedAt = Date.now();
    return { events: state.nativeEvents ?? [], value: forecast(state), objective: state.progress.goalObjective, capturedAtTurn: state.objectiveCapturedAtTurn, lastPrompt: state.lastPrompt ?? '', memoryMaintenance: state.memoryMaintenance };
  });
  if (result.duplicate) return {};
  if (config.memory && kind === 'UserPromptSubmit' && !result.memoryMaintenance) await requireTurnReview(root, event);
  if (config.memory && kind === 'PostToolUse') await noteCaptureActivity(root, event);
  const notes = [];
  if (recovery) notes.push(recovery);
  const fallbackSession = { state:{goalObjective:result.objective},snapshotEvents:()=>result.events };
  if (config.progress) await saveCard(root, id, result.value);
  const hasMemory = config.memory && ['SessionStart','UserPromptSubmit','Stop'].includes(kind) ? await (async () => {
    try {
      const owningMemory = await (await loadMemoryEngine()).memoryRootOf(await memoryProject(root, id));
      return await access(join(owningMemory.root, 'INDEX.md')).then(() => true, () => false);
    } catch { return false; }
  })() : false;
  if (hasMemory && ['SessionStart','UserPromptSubmit'].includes(kind)) {
    try { notes.push(memoryInstructions(await memoryCheckpoint(root, { session: id, persist: true }))); }
    catch (error) { notes.push('Shared memory recovery unavailable: ' + error.message); }
  }
  if (kind === 'SessionStart') {
    notes.push(`Codex Workbench session: ${id}. Project: ${root}. Use this actual session ID for progress and verification. Features: ${JSON.stringify(config)}.`);
    if (config.progress) notes.push('For multi-step work, initialize workbench_progress with the objective and task plan before starting, then update it at meaningful boundaries. Open its previewURL in the Codex side panel for the original live bar. The same host supplies task budgets and amber/red model guidance.');
    if (config.memory && hasMemory) {
      try { notes.push('Shared project memory: ' + JSON.stringify(await memory(root, { action: 'resume' })).slice(0, 2600));
        notes.push('Open memory reminders: ' + JSON.stringify(await reminders(root, { action: 'list' })).slice(0, 1600));
      } catch (e) { notes.push('Shared memory unavailable: ' + e.message); }
    }
    return context(kind, notes.join('\n'));
  }
  if (kind === 'UserPromptSubmit') {
    if (config.memory && hasMemory) {
      const signal = memorySignal({ type: 'user/message', seq: 0, data: { id: event.turn_id ?? sha(event.prompt ?? '').slice(0,20), source: { kind: 'user' }, content: [{ type: 'text', text: event.prompt ?? '' }] } });
      if (signal) {
        try { const reminder = await reminders(root, { action: 'add', session: id, ...signal }); notes.push('Memory request tracked: ' + JSON.stringify(reminder)); }
        catch (e) { notes.push('Memory reminder was not saved: ' + e.message); }
      }
    }
    if (config.judge && result.objective && !questionReply(event.prompt) && result.capturedAtTurn !== event.turn_id && String(event.prompt ?? '').trim().split(/\s+/).length >= 6) {
      const advice = await (dependencies.judge ?? judge)({ operation: 'task-organization', state: taskContext(fallbackSession, result.objective, String(event.prompt), []) }, 8000);
      if (!advice.unavailable && ['new', 'split'].includes(advice.decision)) notes.push(`Advisory task organization (${advice.judge ?? 'unknown backend'}): ${advice.decision}. Consider a separate chat; this suggestion does not move or send anything.`);
    }
    return notes.length ? context(kind, notes.join('\n')) : {};
  }
  if (kind === 'Stop') {
    if (config.verification) {
      const rows = await verificationStatus(root, id);
      const stale = rows.filter(r => r.passed && !r.fresh);
      if (stale.length) notes.push(`${stale.length} earlier passing verification receipt(s) are stale. Recheck affected claims before reporting completion.`);
    }
    if (config.memory && config.judge && hasMemory && event.last_assistant_message && !event.stop_hook_active && !result.memoryMaintenance) {
      try {
        const project = await memoryProject(root, id), engine = await loadMemoryEngine(), snapshot = await engine.buildMemorySnapshot(project);
        const records = await projectReminders(project, 'list', snapshot.projectId);
        const user = result.events.findLast(e => e.type === 'user/message' && e.data.id === event.turn_id);
        const state = memoryContext(fallbackSession, {seq:user?.seq ?? 0}, snapshot, records);
        const resultAdvice = await (dependencies.judge ?? judge)({operation:'memory-reminder',state}, 70000);
        const advice = groundAdvice(state,resultAdvice), review = records.find(r=>r.sessionId==='codex-'+id && r.category==='review' && r.source===(user?'event:'+user.seq:'turn:'+event.turn_id));
        if (advice && review) await projectReminders(project,'annotate',{id:review.id,advice});
      } catch (e) { notes.push('Memory advice unavailable; required review remains pending: ' + e.message); }
    }
    if (config.memory && hasMemory) {
      const completion = await memoryStop(root, event);
      if (completion.decision || completion.systemMessage) return completion;
    }
    return notes.length ? { systemMessage: notes.join('\n').slice(0,3000) } : {};
  }
  return {};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let input = '';
    for await (const chunk of process.stdin) { input += chunk; if (input.length > 2 * 1024 * 1024) throw new Error('Hook input exceeds limit.'); }
    process.stdout.write(JSON.stringify(await ingest(JSON.parse(input))) + '\n');
  } catch (e) { process.stdout.write(JSON.stringify({ systemMessage: 'Codex Workbench hook unavailable: ' + e.message }) + '\n'); }
}
