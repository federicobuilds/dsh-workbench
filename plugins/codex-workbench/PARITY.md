# Agreed functionality and transfer status

DSH source modules and their tests are the reference. Replacing the host API is an
adapter task; replacing mature policies with smaller approximations is not parity.
This document records the review begun after the user rejected the simplified port.

| Capability | Required behavior | Current 0.1.1 result | Transfer action |
|---|---|---|---|
| Shared Memory | Shared authority, bounded paginated index/search/read/resume/verify, revision-safe update and publish, worktree ownership, format lifecycle and recovery | Read/resume/verify/publish and worktree ownership work; update/lifecycle APIs absent | Expose original memory module operations; keep Markdown authoritative until an explicitly requested migration |
| Memory Reminders | Explicit save, completed/blocked goal, passing verification, suggest/milestone/handoff; durable deduplication, lead ownership, category/backend/excerpt/source, published evidence resolution | Store/lifecycle work; several triggers/actions and Judge context missing | Retain original reminder engine, restore host triggers and metadata |
| Task and Goal Progress | Original reducer AND host calibration, workspace/machine history, durable acknowledgment, clock/pause/background/children, scope/revision changes, guard integration, budgets and deduplicated guidance | Pure reducer preserved, host behavior and original UI reduced | Transfer original host and original React component; replace only projections, storage, event feeds and UI mounting |
| Verification Ledger | Original check policy, declared coverage, run/reuse/skip/equivalent alternative, exact native command/result correlation, edit revisions, background ownership, resource/efficiency policies and disk gates | Replaced by a direct argv receipt runner | Restore original ledger modules and a persistent Codex host/IPC adapter; keep native execution policy authoritative |
| Workspace Semantic Index | Original chunking/vectors/filters/fingerprint/drift/atomic writes, configurable build/watch/unwatch/automatic rebuild, progress/status UI | Core preserved, watcher/automatic/configuration interfaces disabled | Restore full original actions and persistent watcher lifecycle |
| Judge and Task Organization | Original memory-worthy classification and sidetrack suggestions, bounded actual memory/reminder/recent/candidate context, backend attribution, deterministic triggers without inference | Direct decisions pass live checks; automatic context incomplete | Preserve original local runner and decision code, restore evidence/context and advisory event integration |

Model/worker routing and duplicate native Codex chat-management features remain outside
the agreed scope. Chat changes or sending messages require the user's actual request;
Judge advice never supplies that authorization.

Host limitations remain explicit: the DSH composer slot is not a verified Codex slot.
The user accepted the original bar in a persistent Codex side panel, with full functionality for both the human and the model. A simplified HTML
card is not equivalent to the original component and is not accepted as full parity.

Acceptance requires original-engine tests plus Codex adapter contract tests and installed
tool/hook/UI checks. A source copy, unit test or successful handshake alone is insufficient.

## Codex ownership and source restoration

The source now hosts the original progress, ledger and semantic lifecycle with a Codex
service adapter and original React clients. Eleven hooks and nine tools are staged.
Codex source metadata is required for the host store and panel. Session files validate
chat/project ownership. A separate codex/ storage namespace prevents DSH calibration or
ledger imports. Semantic storage is fixed to the current Codex project. Judge registry
and interpreter overrides use Codex-specific variables; the default Python environment
and local inference service can be shared without reading DSH conversation data.
Shared project memory/reminders remain shared by design and are labeled accordingly.

On November 18 the combined suite passed 82 tests with two optional live Ollama tests
skipped. This includes original engines plus Codex ownership, native-result correlation,
model guidance, durable calibration, child/background state and hook discovery contracts.
The source preview visibly identifies Codex chat 01a1f0ba-c1cb-7522-b860-1e5826f11acf.
These results do not establish installed native hook execution or full transfer acceptance.
The table above describes the rejected installed 0.1.1 baseline, not the restored source.

The later focused suite passed 14 checks after pausing persisted activity on restart.
Two additional disposable-project tests verify the full memory format lifecycle
(stage/activate/revision conflict/recovery/rollback) and shared DSH/Codex reminder
attribution and publication-backed resolution through the Codex suite. The old DSH
client limitation is a compatibility boundary of that older client, not a separate
Codex memory store. Native trusted app execution remains unverified.

## November 19 live audit findings

The native Settings API sees eleven trusted hooks. Explicit local Clef inference and
shared memory verification succeeded. Nine new regression tests cover prompt retention
on Judge failure, native replay deduplication, background output/namespaced settlement,
restored recent context, proactive backend attribution/reminder creation, disabled-Judge
status access, original renderer fallback with real Markdown formatting, check-process
isolation and rejection of stdout-forged native exits. A dangling global renderer
markdown-it dependency was restored to patched 14.3.3 with its old symlink backed up;
Codex also carries a complete fallback. Original policy engines remain authoritative.

Native shell hook results in this client contain stdout text without authoritative exit
metadata. The ledger must leave those outcomes unverified. Explicit argv verification
receipts establish real exit/freshness evidence, but this does not equal full native-hook
parity. The audit report must retain this limitation. Reconnecting Codex's Workbench MCP
client is required after the controlled service reload before current-chat MCP access can
be accepted. Native app prompt/Stop inference after reconnect remains a separate check.
