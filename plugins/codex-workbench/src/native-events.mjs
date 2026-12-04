import { sha, withSession } from './state.mjs';
import { recordRuntimeAudit, safeDiagnostic } from './runtime-audit.mjs';
import { originalHost } from './original-host.mjs';
import { isTestRun } from '../vendor/verification-ledger/test-runs.mjs';
import { redactText } from '../vendor/redaction.mjs';
import { resourceRoute } from '../vendor/verification-ledger/resource.mjs';
import { memoryCheckpoint, memoryInstructions, memoryStop, requireTurnReview, noteCaptureActivity, MEMORY_CONTINUATION } from './memory-workflow.mjs';
import {questionReply} from './completed-turns.mjs';

const nativeName = name => {
  if (name?.startsWith('functions.')) name = name.slice('functions.'.length);
  if (['Bash','exec_command','functions.exec_command','bash'].includes(name)) return 'bash';
  if (['Read','read_file'].includes(name)) return 'read';
  if (['Edit','edit_file'].includes(name)) return 'edit';
  if (['Write','write_file'].includes(name)) return 'write';
  if (name?.endsWith('workbench_semantic')) return 'dsh_search_workspace';
  if (name?.endsWith('workbench_check')) return 'check';
  return name;
};
function outcome(raw) {
  // This Codex client passes shell stdout as text. Printed JSON is not native metadata.
  if (typeof raw === 'string') return null;
  if (!raw || typeof raw !== 'object') return null;
  if (raw.structuredContent) return outcome(raw.structuredContent);
  if (Array.isArray(raw.content) && raw.content.length === 1 && raw.content[0].type === 'text') return outcome(raw.content[0].text);
  return raw;
}
function responseShape(value, depth = 0) {
  if (depth > 4) return typeof value;
  if (typeof value === 'string') { try { return { encoded: responseShape(JSON.parse(value), depth + 1) }; } catch { return 'text'; } }
  if (Array.isArray(value)) return value.slice(0,4).map(item=>responseShape(item,depth+1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0,12).map(([key,item])=>[key,responseShape(item,depth+1)]));
  return typeof value;
}
function toolExecution(event, exec) {
  const input = event.tool_input ?? {};
  return { ...exec, callId: event.tool_use_id, name: nativeName(event.tool_name),
    arguments: { ...input, ...(typeof (input.cmd ?? input.command) === 'string' ? { command: input.cmd ?? input.command } : {}),
      workdir: input.workdir ?? input.cwd ?? event.cwd } };
}

async function dispatchHostEvent(root, event, options = {}) {
  const host = await originalHost(root, options), id = event.session_id;
  const exec = await host.execFor(id), session = exec.agent.session, kind = event.hook_event_name;
  const notes = [];
  if (['SubagentStart','SubagentStop'].includes(kind)) {
    await host.child(id, event.agent_id, kind === 'SubagentStart' ? 'running' : 'idle');
    return { snapshot: await host.snapshot(id) };
  }
  if (event.agent_id || event.agent_type) return {};
  if (kind === 'UserPromptSubmit') {
    const text = redactText(String(event.prompt ?? '')).text;
    await withSession(root, id, state => {
      state.memoryMaintenance = Boolean(event.memory_maintenance) || text.startsWith(MEMORY_CONTINUATION);
      if (!state.memoryMaintenance) state.memoryGate = null;
    });
    const previousObjective = session.state.goalObjective;
    if (host.services.dshJudge.routingEnabled && previousObjective && !questionReply(text) && text.trim().split(/\s+/).length >= 6) {
      let advice;
      try { advice = await host.organize(id, text); } catch (error) { advice = { action: 'unavailable', reason: safeDiagnostic(error) }; }
      if (advice.action === 'unavailable') notes.push('Task organization Judge unavailable; continue using the actual task context.');
      if (['new','split','existing'].includes(advice.action)) notes.push(`Task organization (${advice.judge ?? 'rule'}): ${advice.action}. ${advice.reason ?? ''} ${advice.sourceText ?? ''}`);
    }
    const message = { id: event.turn_id, source: { kind: 'user' }, content: [{ type: 'text', text }] };
    await host.fold(session, 'turn/start'); exec.agent.status = 'running';
    await host.fold(session, 'user/message', message);
    if (host.features.memory && !event.memory_maintenance && !text.startsWith(MEMORY_CONTINUATION)) await requireTurnReview(root, event);
    // The original efficiency objective folder supplies bounded carry/continue behavior.
    host.services.efficiency.noteMessage(session.id, text, event.turn_id, 'observed');
    const objective = host.services.efficiency.getObjective(session.id, exec.agent);
    if (!session.state.goalObjective && text.trim().split(/\s+/).length >= 6) {
      await host.fold(session, 'goal/change', { kind: 'goal/change', operation: 'set', goal: {
        id: 'codex-observed-task', objective: objective?.text ?? text.slice(0, 1200), phase: 'active',
      } });
    }
  }
  if (kind === 'PreModelRequest') { exec.agent.status = 'running'; await host.fold(session, 'step/start'); }
  if (kind === 'PostModelRequest') await host.fold(session, 'step/end');
  if (kind === 'PreToolUse') {
    exec.agent.status = 'running';
    const tool = toolExecution(event, exec);
    const reason = await host.before(tool);
    if (reason) return { hookSpecificOutput: { hookEventName: kind, permissionDecision: 'deny', permissionDecisionReason: reason } };
    await host.fold(session, 'tool/call', { callId: event.tool_use_id, name: tool.name });
  }
  if (kind === 'PostToolUse') {
    const tool = toolExecution(event, exec), raw = outcome(event.tool_response);
    let result = { isError: Boolean(raw?.isError), value: raw };
    if (tool.name === 'bash') {
      if (raw?.isError !== true && Number.isInteger(raw?.exit_code)) {
        result = { isError: false, value: { kind: 'foreground', exitCode: raw.exit_code, signal: raw.signal ?? null,
          timedOut: Boolean(raw.timedOut), aborted: Boolean(raw.aborted), cwd: tool.arguments.workdir,
          stdout: { text: String(raw.output ?? ''), truncated: Boolean(raw.output_truncated) }, stderr: { text: '' } } };
      } else if (raw?.isError !== true && raw?.session_id !== undefined) {
        const jobId = String(raw.session_id);
        await host.job({ id: jobId, owner: session.id, kind: 'bash', label: tool.arguments.command,
          status: 'running', output: String(raw.output ?? ''), cwd: tool.arguments.workdir });
        result = { isError: false, value: { kind: 'background', jobId, cwd: tool.arguments.workdir } };
        await host.fold(session, 'job/registered', { jobId });
      } else result = { isError: true, value: { kind: 'unknown' } };
    }
    if (nativeName(event.tool_name) === 'write_stdin' && raw?.isError !== true) {
      const jobId = String(event.tool_input?.session_id ?? '');
      let job; try { job = host.services.jobs.get(jobId, session.id); } catch {}
      if (job) {
        const terminal = Number.isInteger(raw?.exit_code);
        await host.job({ ...job, ...(terminal ? { status: 'completed', detail: 'exit code: ' + raw.exit_code } : {}),
          output: (job.output ?? '') + String(raw.output ?? ''), truncated: Boolean(job.truncated || raw.output_truncated) }, 'producer');
        if (terminal) await host.fold(session, 'job/settled', { jobId });
      }
    }
    await host.after(tool, result);
    await host.fold(session, 'tool/result', { message: { toolCallId: event.tool_use_id, isError: result.isError } });
    if (/(^|__)update_plan$/.test(nativeName(event.tool_name) ?? '') && !result.isError && Array.isArray(event.tool_input?.plan)) {
      const todos = event.tool_input.plan.map(t => ({ content: String(t.step), status: t.status }));
      await host.fold(session, 'todo/write', { todos });
      if (!session.state.goalObjective) await host.fold(session, 'goal/change', { kind: 'goal/change', operation: 'set', goal: {
        id: 'codex-plan', objective: todos.map(t => t.content).join('; ').slice(0,1200), phase: 'active',
      } });
    }
  }
  if (['Stop','Interrupt','SessionEnd'].includes(kind)) {
    if (event.last_assistant_message) await host.fold(session, 'assistant/message', { interrupted: kind === 'Interrupt', message: {
      content: [{ type: 'text', text: redactText(String(event.last_assistant_message)).text }],
    } });
    const maintenance = event.stop_hook_active || await withSession(root, id, state => Boolean(state.memoryMaintenance));
    await host.fold(session, 'turn/end', { reason: { kind: kind === 'Interrupt' ? 'interrupted' : maintenance ? 'memory-maintenance' : 'completed' } });
    exec.agent.status = 'idle';
  }
  if (host.features.memory && kind === 'PostToolUse') await noteCaptureActivity(root, event);
  if (host.features.memory && kind === 'Stop') {
    // Listing drains the original asynchronous Judge/reminder jobs before the
    // gate inspects shared state. Otherwise Stop races reminder creation.
    await host.invoke('memory_reminders', { action: 'list' }, id).catch(() => {});
    const completion = await memoryStop(root, event);
    if (completion.decision || completion.systemMessage) return { ...completion, snapshot: await host.snapshot(id) };
  }
  if (host.features.memory && ['SessionStart', 'UserPromptSubmit'].includes(kind)) {
    try { notes.push(memoryInstructions(await memoryCheckpoint(root, { session: id, persist: true }))); }
    catch (error) { notes.push('Shared memory recovery unavailable: ' + safeDiagnostic(error) + '. Do not claim pending saves are complete.'); }
  }
  // PreModelRequest output cannot inject model context. Deliver the original budgets
  // and transition-deduplicated guidance at supported prompt/tool-result boundaries.
  if (kind === 'SessionStart') {
    notes.push(`Codex Workbench session: ${id}. Project: ${root}. For multi-step work, report the objective and task plan through workbench_progress and open its previewURL in the persistent side panel. Use workbench_check before native test commands; the original ledger records exact native execution, edit revisions, background outcomes and reuse decisions. Native execution and permission policies still apply.`);
    try { if (host.features.memory) notes.push('Shared project memory: ' + JSON.stringify(await host.invoke('shared_memory', { action: 'resume' }, id)).slice(0,2600)); }
    catch (e) { notes.push('Shared memory unavailable: ' + e.message); }
  }
  if (['SessionStart','UserPromptSubmit','PostToolUse'].includes(kind)) notes.unshift(await host.guide(id, { delta: true, force: kind === 'SessionStart' }));
  return { ...(notes.some(Boolean) ? { hookSpecificOutput: { hookEventName: kind, additionalContext: notes.filter(Boolean).join('\n').slice(0,12000) } } : {}),
    snapshot: await host.snapshot(id) };
}

export function requiresCheck(event) {
  const name = nativeName(event.tool_name), command = event.tool_input?.cmd ?? event.tool_input?.command;
  return name === 'bash' && typeof command === 'string' && isTestRun(command);
}
export function resourceCheckpoint(event) {
  if (nativeName(event.tool_name) !== 'bash') return null;
  try { resourceRoute(event.tool_input?.cmd ?? event.tool_input?.command ?? ''); return null; }
  catch (error) { return error.message; }
}

const inFlight = new Map();
export async function hostEvent(root, event, options = {}) {
  const host = await originalHost(root, options), session = await host.loadSession(event.session_id);
  const kind = event.hook_event_name;
  const identity = event.tool_use_id ?? (kind?.includes('ModelRequest') ? event.request_id : event.turn_id);
  const key = identity ? sha(JSON.stringify([kind, identity, kind === 'UserPromptSubmit' ? event.prompt : '', kind === 'Stop' ? Boolean(event.stop_hook_active) : false])) : null;
  if (key && session.seen.has(key)) return {};
  const flightKey = root + '\0' + event.session_id + '\0' + key;
  if (key && inFlight.has(flightKey)) return inFlight.get(flightKey);
  const pending = (async () => {
    const start = Date.now(); let status = 'ok';
    try {
      const result = await dispatchHostEvent(root, event, options);
      if (key && result.hookSpecificOutput?.permissionDecision !== 'deny') { session.seen.add(key); session.seen = new Set([...session.seen].slice(-500)); await withSession(root,event.session_id,state=>{state.seen=[...session.seen];}); }
      return result;
    } catch (error) { status='error'; throw error; }
    finally {
      const raw = outcome(event.tool_response);
      await recordRuntimeAudit(root, { kind:'hook', event:kind, session:event.session_id, eventKeys:Object.keys(event).slice(0,25), status, elapsedMs:Date.now()-start,
        ...(event.tool_name ? { tool:event.tool_name, callIdPresent:Boolean(event.tool_use_id), inputKeys:Object.keys(event.tool_input??{}).slice(0,20), commandIncludesOrchestrator:/tools\.\w+|functions\.exec/.test(event.tool_input?.command ?? ''), responseShape:responseShape(event.tool_response), responseKind:typeof event.tool_response, responseKeys:raw && typeof raw==='object'?Object.keys(raw).slice(0,20):[], authoritativeExit:Number.isInteger(raw?.exit_code), background:Boolean(raw?.session_id) } : {}) }).catch(()=>{});
    }
  })();
  if (key) inFlight.set(flightKey,pending);
  try { return await pending; } finally { if(key)inFlight.delete(flightKey); }
}
