# MCP Discovery and Secret Gate

Standalone DeepSeek Harness plugin for MCP discovery enforcement, tool-result redaction, and the `dsh_governance_events` query. It uses the DSH tools registry and optionally the storage domain service.

Install the package as a DSH plugin. Do not enable it alongside the bundled `dsh-governance` gates: both register the same guard and tool. Run `npm test` with Node.js 24.9 or newer. Source was extracted from `dsh-governance`; confirm the applicable license before redistribution.

## Recovering from an MCP guard refusal

A refusal stops that invocation. Keep the user's task, chosen server and operation.
Follow the guard's `Next step` rather than trying equivalent shell wrappers or
starting unrelated tool, configuration or infrastructure work.

For discovery, load the MCP router skill, read the complete server catalog, then
read the selected tool's complete help. Run each discovery command alone in the
foreground. Use output filters only for operation results after discovery;
`--head`, `--jq`, `--limit`, pipes and redirects cannot establish a complete schema
receipt. The next refusal explains failed exits, incomplete output or backend
errors without echoing the command arguments or backend response. Once the
prerequisite succeeds, continue the original operation with its original arguments.

A syntax refusal calls for a direct command with literal arguments. Preserve
required settings; report a specific setting blocker rather than silently removing
it. An authorization refusal needs the exact user approval identified by the guard.
Repeating discovery cannot grant it. If the corrected step still fails, report the
concrete blocker; do not switch servers or edit the guard to get around it.

This changes guidance, not admission rules. Failed, filtered, background or
truncated discovery still provides no permission or verified schema receipt.
