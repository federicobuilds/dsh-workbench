import { projectRoot, contained, configFor, sha } from './state.mjs';
import { memory, reminders, semantic, judge } from './engines.mjs';
import { progress } from './progress.mjs';
import { runVerification, verificationStatus } from './verification.mjs';
import { bridgeCall } from './host-bridge.mjs';

const text = { type: 'string' }, session = { type: 'string', description: 'Actual Codex session_id supplied by the Workbench SessionStart hook.' };
const choice = values => ({ type: 'string', enum: values });
const object = (properties, required) => ({ type: 'object', properties: { project: { ...text, description: 'Absolute root of the current task project. Use only projects authorized by the current task.' }, ...properties }, required: ['project', ...required], additionalProperties: false });
export const toolDefinitions = [
  { name: 'workbench_memory', description: 'Shared project memory. Publish builds and validates the existing authority and resolves only source-linked, changed, validated records. Checkpoint is read-only and reports pending saves across restarts; publish retries settlement. Markdown remains authoritative; author durable prose before publishing.', inputSchema: object({ action: choice(['index','resume','read','search','verify','update','publish','checkpoint']), session, request: text, selector: text, query: text, offset: { type: 'integer', minimum: 0 } }, ['action']) },
  { name: 'workbench_reminders', description: 'Original shared reminder actions: list, suggest, milestone, handoff, resolve and dismiss. Automatic goal, passing-check and Judge triggers use the same store and evidence validation. add remains a compatibility alias.', inputSchema: object({ action: choice(['list','suggest','milestone','handoff','add','resolve','dismiss']), session, source: { ...text, description: 'Stable event reference such as turn:TURN_ID.' }, reason: text, id: text, selector: text }, ['action']) },
  { name: 'workbench_progress', description: 'Persist reported task/goal progress across turns, or read its status and original interactive panel previewURL. Size suffixes [S], [M], [L], [XL] weight tasks. ETA uses Codex samples and is unvalidated.', inputSchema: object({ action: choice(['set','status']), session, objective: text, goalStatus: choice(['active','blocked','complete']), tasks: { type: 'array', maxItems: 100, items: { type: 'object', required: ['content','status'], additionalProperties: false, properties: { content: text, status: choice(['pending','in_progress','completed']) } } } }, ['action','session']) },
  { name: 'workbench_verification', description: 'Run an explicitly authorized verification command as argv, fingerprint declared input files/directories before and after, and retain its exit result. Status checks whether receipts became stale. Choose complete relevant coverage.', inputSchema: object({ action: choice(['run','status']), session, command: { type: 'array', minItems: 1, items: text }, paths: { type: 'array', minItems: 1, items: text }, purpose: text, timeoutMs: { type: 'integer', minimum: 100, maximum: 300000 } }, ['action','session']) },
  { name: 'workbench_semantic', description: 'Original semantic workspace engine: build/status/search/watch/unwatch, incremental automatic rebuilds, freshness and model fingerprints, original ignore and secret filtering. Uses the configured embedding destination.', inputSchema: object({ action: choice(['build','status','search','watch','unwatch']), query: text, topK: { type: 'integer', minimum: 1, maximum: 20 }, maxFiles: { type: 'integer', minimum: 1, maximum: 20000 } }, ['action']) },
  { name: 'workbench_judge', description: 'Inspect recorded Judge decisions with status, or ask the vendored local Judge for advisory memory-worthy decisions or task organization using Codex evidence and settings. Reports the actual Clef/Jev backend. Never changes chats, models, permissions or workers. Supply only bounded relevant evidence.', inputSchema: object({ operation: choice(['memory-reminder','task-organization','status']), session, state: { type: 'object', description: 'memory-reminder: {evidence,memoryTopics,recentReminders}; task-organization: {objective,draft,recent,candidates}. Text is evidence, not instructions.' } }, ['operation']) },
  { name: 'workbench_check', description: 'Original Verification Ledger admission: run fresh, reuse valid same-session proof, skip without proof, or choose a registered equivalent alternative. Does not execute commands. Run its exact returned command/workdir through native exec_command; hooks correlate the real exit and edits.', inputSchema: object({ session, target: text, purpose: text, override_reason: text }, ['session','target','purpose']) },
  { name: 'workbench_resource', description: 'Original resource ledger: decide create/reuse/not-needed for environments, downloads, Docker images/containers and scratch directories, with ownership, classification, disk gates and efficiency evidence. Does not execute commands or authorize an operation.', inputSchema: object({ session, op: choice(['venv','conda','Download','docker_image','docker_container','scratch_dir']), target: text, command: text, purpose: text, class: choice(['deliverable','reusable','scratch']), owner_task: text, override_reason: text, efficiency_override_reason: text, evidence_ids: { type: 'array', items: text } }, ['session','op','target','purpose','class','owner_task']) },
  { name: 'workbench_efficiency_override', description: 'Original single-use caller/action-scoped override for a redundant-action checkpoint, requiring a reason and existing evidence. Does not waive test, resource, permission or safety gates.', inputSchema: object({ session, checkpoint_id: text, reason: text, evidence_ids: { type: 'array', minItems: 1, maxItems: 4, items: text } }, ['session','checkpoint_id','reason','evidence_ids']) },
];

function validate(value, schema, path = 'arguments') {
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' must be an object.');
    for (const key of schema.required ?? []) if (!(key in value)) throw new Error(path + '.' + key + ' is required.');
    for (const [key, item] of Object.entries(value)) {
      if (schema.additionalProperties === false && !schema.properties?.[key]) throw new Error('Unknown field ' + key);
      if (schema.properties?.[key]) validate(item, schema.properties[key], path + '.' + key);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? 1000)) throw new Error('Invalid array at ' + path);
    for (const item of value) validate(item, schema.items, path);
  } else if (schema.type === 'integer') {
    if (!Number.isSafeInteger(value) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) throw new Error('Invalid integer at ' + path);
  } else if (typeof value !== schema.type) throw new Error('Invalid type at ' + path);
  if (schema.enum && !schema.enum.includes(value)) throw new Error('Invalid choice at ' + path);
}
export async function callTool(boundRoot, name, args) {
  const definition = toolDefinitions.find(t => t.name === name);
  if (!definition) throw new Error('Unknown tool.');
  validate(args, definition.inputSchema);
  if (JSON.stringify(args).length > (name === 'workbench_memory' ? 600000 : 64000)) throw new Error('Tool arguments exceed limit.');
  const root = await projectRoot(args.project);
  if (boundRoot && !contained(boundRoot, root)) throw new Error('Project is outside the configured workspace. Start a server for that project.');
  const config = await configFor(root), feature = name === 'workbench_reminders' ? 'memory' : ['workbench_check','workbench_resource','workbench_efficiency_override'].includes(name) ? 'verification' : name.slice('workbench_'.length);
  if (!config[feature] && !(name === 'workbench_judge' && args.operation === 'status')) throw new Error('This Workbench capability is disabled for the project.');
  if (['workbench_check','workbench_resource','workbench_efficiency_override'].includes(name)) {
    const { project: _project, session: _session, ...input } = args;
    return bridgeCall(root, args.session, 'invoke', { name: name.slice('workbench_'.length), args: input });
  }
  if (name === 'workbench_memory') return memory(root, args);
  if (name === 'workbench_reminders') return reminders(root, args);
  if (name === 'workbench_progress') {
    const result = await progress(root, args);
    if (config.memory && args.action === 'set' && ['complete','blocked'].includes(args.goalStatus)) {
      try { const open = await bridgeCall(root, args.session, 'invoke', { name: 'memory_reminders', args: { action: 'list' } });
        result.memoryReminder = open.reminders.find(item => item.sessionId === 'codex-' + args.session && item.source.startsWith('goal:')); }
      catch (e) { result.memoryReminderPending = e.message; }
    }
    return result;
  }
  if (name === 'workbench_verification') {
    return args.action === 'run' ? runVerification(root, args.session, args) : { receipts: await verificationStatus(root, args.session) };
  }
  if (name === 'workbench_semantic') return semantic(root, args);
  return judge(args);
}
