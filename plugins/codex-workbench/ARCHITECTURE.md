# Current Codex adapter architecture, 0.2.0

The rejected 0.1.1 prototype below is historical. Current source preserves original
progress host/calibration, original React controls, original ledger policies and
semantic watcher/UI lifecycle. The persistent MCP owner supplies host services and
an authenticated loopback bridge for short-lived hook processes. Nine tools and
eleven hooks replace the prototype interfaces. Source tests and live installed
activation are separate acceptance stages.

Codex owns its calibration and ledger envelope under `codex/original-host.json`,
with `application: codex`. Native chat/project records and panel snapshots validate
identity. No DSH conversation or execution stores are loaded. Internal original
DSH domain names remain implementation identifiers only. Original Judge code uses
a bundled registry and Codex-specific overrides. The existing Python venv and local
inference endpoints can be shared as executable services. Shared project memory
and reminders intentionally remain in the existing Kilo authority.

Both human and model use the original state: the panel mounts original controls;
supported hook boundaries inject original budgets and deduplicated pace guidance.
Model/worker routing and duplicate native chat management remain outside scope.

## Derived semantic storage, 2026-11-19

Semantic indexes live in `~/.codex/workbench-cache/semantic`, keyed by the existing
workspace hash, for every project. They are machine-local derived data. The runtime
copies an existing project index atomically on first use without removing its cloud
source. Automatic builds, watching, search and freshness checks remain enabled.
Unchanged builds preserve the index file and indexed timestamp; this prevents a full
upload snapshot for every no-op rebuild in older or explicitly configured stores.
The maintained source, prepared marketplace and installed package carry this fix.
Project configuration and authoritative shared Markdown memory retain their existing
locations. Existing long-lived MCP owners require a reconnect to load code changes.

## Historical prototype design

# Codex Workbench

Scope: shared project memory and reminders, task/goal progress, verification receipts,
local semantic workspace search, and advisory memory/task decisions. Native Codex chat,
model, permission and worker management remain with Codex.

## Phases

- [x] Ground: inspect installed DSH modules, CLIs and current Codex hook/plugin docs.
- [x] Sketch: compare process-per-CLI integration with a standalone MCP event reducer.
- [x] Agree: user authorized the five capabilities; no additional design checkpoint.
- [x] Implement and verify the hybrid: 15 integration tests, normal-profile install,
  and installed MCP handshake. Hook trust and new-chat pickup remain a user step.
- [x] Revise when real integration contradicts the sketch: plugin MCP starts in its
  installation directory, so explicit project parameters replace the initial cwd binding.
  Root discovery, linked worktree memory ownership and child-process deadlines were fixed
  after independent review.

## Usage and contract

The installed plugin supplies six bounded MCP tools: memory, reminders, progress,
verification, semantic search/index and advisory judge. A single hook entrypoint accepts
Codex JSON events on stdin. `node src/cli.mjs status PROJECT SESSION` produces a local
HTML progress card as well as JSON. No composer injection or transcript parsing.

```
handleTool(name, args) -> JSON result
ingest(event) -> supported Codex hook output
withSession(project, sessionId, update) -> atomically persisted state
snapshotFiles(project, paths) -> complete content fingerprint or explicit failure
```

## Synthesis

Two independent read-only design passes examined real modules. CLI-only reuse minimizes
extraction but cannot correlate hooks and state well. A complete rewrite would duplicate
memory ownership and mature ignore/freshness logic. The hybrid vendors pure progress and
semantic engines, plus the existing memory/reminder files with relative imports and an
additive `codex-chat` evidence namespace. The installed Kilo memory renderer remains the
Markdown engine dependency. Judge uses the existing installed bounded local runner.

State belongs in PROJECT/.codex-workbench, separately from authoritative memory. Session
files use exclusive locks and atomic replacement. Verification runs explicit argv commands
and fingerprints declared files before and after; no passing receipts are inferred from
arbitrary tool output. File changes invalidate receipts on inspection, including shell
edits and edits by another chat. Incomplete snapshots never establish a pass.

Plugin MCP processes start in the installed plugin directory. Each tool therefore names
the current authorized task project explicitly, under normal MCP tool approval. Setting
WORKBENCH_PROJECT_ROOT restricts calls to that project's subtree. Filesystem traversal
is contained to each selected project. The server never enumerates chat history. Hooks
resolve their supplied cwd to the owning project.
Local Judge calls are advisory, identify the actual backend, and cannot route chats or
authorize operations. No hosted inference is enabled. Feature switches are read from
PROJECT/.codex-workbench/config.json and default to the five selected capabilities.

## Sources

Official plugin packaging: https://developers.openai.com/plugins/build/plugins
Official hook contract: https://learn.chatgpt.com/docs/hooks
Vendored files and transformations are recorded in vendor/PROVENANCE.json.

## Hook discovery repair, 0.1.1

The installed Codex 0.169.0-alpha.11.1 parsed the enabled plugin, skills and MCP server,
but both plugin/read and hooks/list returned zero bundled hooks. The hooks feature was
enabled. A temporary user hooks.json containing the same nine definitions returned all
nine as untrusted with no errors. The installer therefore registers a single user-scoped
copy with absolute installed script paths and removes bundle declarations/default discovery.
Unrelated user hooks are preserved, an existing file is backed up, and no trust is granted.
The regression test exercises the actual app-server hooks/list method, not just JSON parsing.
