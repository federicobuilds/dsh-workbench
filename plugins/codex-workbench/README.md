# Codex Workbench

Embedding efficiency: the Codex-owned `src/embedding-runtime.mjs` retains completed batches in a local SQLite WAL cache, keyed by content hash and embedding identity. It stores vectors and hashes, without source text or paths. The default logical budget is 128 MiB; SQLite/WAL overhead is additional. Invalid entries are recomputed, and cache failure falls back to normal inference with diagnostics. Status retains validated publication metadata and coalesces drift checks.

Background inference uses eight-chunk batches with target duty ratios of 15% on macOS battery power and 50% on AC. Other platforms use the AC policy. Cooldown is capped at 30 seconds; interactive search takes priority and bypasses it. Power is checked on demand with a 60-second cache. These scheduling targets are not CPU or energy caps. Mandatory memory capture stays independent; production battery improvement remains unmeasured.

Completed-source recovery supplements Stop. Fresh hooks register actual Codex
transcript locators; the local completion service discovers completed revisions
and finishes memory saves while the originating chat is idle. A tool-disabled,
ephemeral Codex reviewer receives bounded redacted narrative findings and relevant
owning memory. Every finding needs a disposition. The coordinator alone writes
topics, index, changelog and readable companions, validates publication and settles
exact source-linked reviews. No user-role reminder message or persistent maintenance
chat is created, and whole conversations are never sent to Clef.

Capture health is separate from publication validity. Private, explicitly read-only,
incomplete or unsupported sources remain pending/degraded with their reason.
Later completed revisions reopen coverage. A pre-final save does not prove final
coverage. Enrollment covers future completions and existing pending reviews,
without silently certifying all earlier history. The persistent macOS service is
installed by `scripts/install-codex-memory-reliability.mjs`; local state and logs
live under `~/.codex/workbench-runtime`. Existing per-project `memory:false`
configuration disables automatic maintenance.

Capture coverage no longer depends on the local Judge recognizing a finding.
Every ordinary turn opens one source-linked review in the existing reminder store.
The lead reviews uncertainty, verification limits, capacity constraints and
corrections as well as successful outcomes. Non-durable results can be explicitly
dismissed with reasons. Later tool evidence reopens review after a prior save or
dismissal. Internal save continuations do not create new capture work. This keeps
proactive saves possible before Stop, without adding a second knowledge store.

Project memory saves are proactive. The synchronous Stop gate waits for reminder
detection and asks the lead model to finish unsaved durable work before answering.
It uses Codex's supported bounded continuation, persists pending/error state, and
supplies recovery instructions on project resume. Failed publication never counts
as saved, and exhausted retries remain visible without trapping the turn.

Author the existing shared Markdown, index and changelog, update their readable
explanations, then call `workbench_memory` action `publish`. Publication uses the
existing renderer and validator and settles only exact source-linked changed
records. `checkpoint` inspects pending work without writes; `publish` retries settlement.
Explicit read-only user tasks are not continued into memory writes.
Shared DSH/Kilo edits are preserved; callbacks and save continuations do not create
a second memory store or their own inferred project facts. The panel exposes the
last checked pending/validated/error status, rather than treating reminders as saves.

Codex adapters for the five selected DSH capabilities. The original progress host,
React controls, verification policies, memory engines, semantic index and Judge
decision functions are vendored. `PARITY.md` records acceptance boundaries.

## Memory routing, recovery and audits

A chat keeps its own execution state. Shared memory follows the verified project
owner. A source outside that owner needs two exact-session entries in
`.codex-workbench/config.json`:

- Source workspace: `{"memoryProjects":[{"session":"SESSION_ID","project":"/absolute/owner"}]}`.
- Owning workspace: `{"memorySources":[{"session":"SESSION_ID","cwd":"/absolute/source"}]}`.

These grants apply to that session and source directory. Other chats, including
child sessions, require their own verified route. Missing or conflicting grants
remain blocked. Existing descendant mappings and the nearest existing memory
ancestor still work. Memory tools, reminder hooks and Stop use the same resolver.

Recovery searches native active and archived source locations by exact session
identity. Each completed revision retains its original locator, range and narrative
hash; replacements are rejected. Separate archive snapshots have separate cursors.
A blocked foreign turn does not prevent later owned turns from being reviewed.
Compressed sources use resumable decoded offsets without retaining a decompressed
copy. Seeking a compressed prefix can still take time.

Run a bounded publication audit with an explicit JSON array of absolute roots:

```sh
node plugins/codex-workbench/src/memory-audit.mjs --projects /absolute/projects.json --state /absolute/local/audit.json --timeout-ms 30000
```

Each workspace runs in a separate process group with a deadline. The next workspace
continues after a timeout. `--resume` retains prior observations and retries pending
slots; add `--retry-failed` to retry failures. Start a new audit for fresh validation.
The result distinguishes publication validity from pending source reviews. Inspect
each workspace status even when the audit command completes successfully.

The audit replaces one private metadata checkpoint, capped at 512 KiB. It stores
counts and missing references, with no transcripts or memory bodies. Closed
reminders discard obsolete baseline document-hash maps but retain source identity,
resolution and deduplication keys. Open reminders keep their full evidence. Routine
unchanged capture health stays local, with a five-minute cloud heartbeat; changed
pending or error state is mirrored immediately.

## Data ownership

Progress, timing calibration, check evidence, jobs, child-agent status, recent messages
and task candidates come from Codex events. They never import the DSH chat database,
progress store or verification store. Original internal domain names remain for source
compatibility; their storage is separate and explicitly marked `application: codex`.
The panel identifies its actual Codex chat and absolute project. It rejects mismatched
source metadata. The model receives the same source identity and original task budgets,
pace warnings, check decisions and reminder guidance.

Project memory and reminders intentionally use the existing `.kilocode/memory/`
authority shared by DSH, Kilo and Codex. Shared historical records can describe DSH;
that does not make them Codex execution evidence. Codex reminder evidence is marked
`codex-chat/SESSION/EVENT`. Older DSH reminder clients can list it but require the
Codex adapter to resolve this namespace. No DSH live files are changed by installation.

## Installation and use

Run `node scripts/install-codex-workbench.mjs` from the repository root. The installer
stages the built bundle, installs the local marketplace plugin and registers eleven
user hooks in `~/.codex/hooks.json`, preserving unrelated entries and backing up the
old file. It never grants hook trust. Review the exact definitions in Codex Settings
and reconnect the plugin after an upgrade. Native pickup must be checked separately
from source tests and a direct MCP handshake.

Every tool requires the authorized task's absolute project. Hooks use native `cwd`
and `session_id`; they read event fields, never transcript files. `workbench_progress`
returns `previewURL` for the original bar in a persistent side panel. The panel and
model share the original host. The persistent MCP owner coordinates hooks over an
authenticated loopback channel. On restart it reuses its endpoint where available.
The original clock, pause, revision, earned-value and forecast controls are retained.
Timing accuracy is still unvalidated. Completion percentages are reported progress.

Use `workbench_check` before native test commands. It returns the original admission
result and declared coverage; native Codex execution retains its own permissions.
Only exact observed native exit/owned background settlement establishes ledger proof.
`workbench_resource` and `workbench_efficiency_override` retain the original policies.
`workbench_verification` remains an additional explicit argv receipt interface.

Semantic build/status/search/watch/unwatch retain original filters, freshness and
configuration. The index and automatic watcher belong to Codex in this project's
`.codex-workbench/semantic`. Defaults use loopback Ollama `embeddinggemma:300m`.
The original Index controls show its destination and the workspace text it sends.

Judge is advisory and receives bounded Codex evidence plus shared memory/reminder
context. It cannot move chats or route workers. The vendored registry defaults to
local inference; external inference is refused. Use `CODEX_WORKBENCH_JUDGE_CONFIG`
and `CODEX_WORKBENCH_JUDGE_PYTHON` for Codex-specific overrides. DSH and Kilo registry
overrides are ignored. The default interpreter reuses the installed DSH Python venv;
this shares executable dependencies, not chat or execution state.

## Configuration and verification

Feature flags and original check/index settings are in `.codex-workbench/config.json`:

```json
{"memory":true,"progress":true,"verification":true,"semantic":true,"judge":true}
```

Node 24.9+ is required. `npm ci` installs pinned build dependencies; `npm run build`
bundles React and the original clients. Installed runtime files do not require
node_modules. Markdown publication uses the installed Kilo renderer with a vendored
fallback; the original memory lifecycle CLI is `vendor/memory/cli.mjs`. Format
migration requires the user's actual request.

Run `npm test` for original-engine and adapter tests. Two original live Ollama tests
are opt-in. Run `node scripts/check-codex-workbench-hooks.mjs` from the project root
for actual Settings API discovery. Uninstalling the plugin does not remove the
separate user hook entries; remove its Workbench entries as well.

Source provenance and transformations are recorded in `vendor/PROVENANCE.json`.
AGPL-3.0-only; bundled dependency licenses are under `assets/licenses` and vendor.

## November 19 runtime audit

Judge `operation: status` returns bounded decision metadata, including automatic-prompt,
automatic-turn and explicit-tool calls, actual backend, elapsed time and availability.
An optional session filters the records. Prompt/tool bodies are never logged. The panel
shows the latest recorded Judge result for its Codex chat. A Judge failure preserves
native prompt context. Replayed successful callbacks are deduplicated; a previously
denied call can be admitted after receiving its original check grant. Background polls
retain intermediate output, and restart restores bounded actual Codex user messages.

This Codex build supplies shell hook results as stdout text without an authoritative
exit code. Such results, including JSON printed by a shell, remain unverified. Use the
explicit `workbench_verification` argv interface for passing receipts. Native-hook
verification is therefore partial in this client, even though original check admission,
reuse and invalidation work with structured native outcomes in the adapter contracts.
No output text is promoted to an exit status.

Checks do not inherit plugin runtime-control environment variables. Markdown publication
uses the existing shared renderer when loadable and the complete vendored original
renderer otherwise. The fallback includes pinned markdown-it 14.3.3, including its
license; this preserves Markdown formatting without relying on DSH/Kilo dependency caches.
