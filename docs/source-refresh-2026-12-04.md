# Source refresh, December 4, 2026

The previous public DSH baseline was November 14; MCP Toolbox was November 12. The Codex distribution was absent. This refresh adds the complete maintained Codex 0.2.0 suite and updates 29 DSH packages from maintained development roots, using installed profile sources only where no maintained root exists.

The source freshness report records intentional exceptions: public Judge 1.0.2 is ahead of the maintained 1.0.1 copy; public security, portability, model refresh and owner checks are retained. Chat Folders migration seeds are empty because personal chat IDs and topics must not ship.

Exact shared engines are refreshed with `npm run sync:engines`; `npm run sync:check` rejects drift. Runtime and functional adapters are pinned separately and need explicit review. Review each adapter diff, then pass repeatable `--accept-adapter <vendor-relative-file>` and a substantive `--review-note` to the sync CLI. Never accept a changed hash merely to make CI pass. npm dependency records are excluded from engine copying.

Keep the maintained local source and this distribution aligned when changing a plugin. Preserve documented public sanitization and host-specific adaptation. MCP Toolbox has its own per-file source-sync manifest and optional local source-root check. There is no scheduled sync job.

Publishing these sources does not alter installed DSH/Codex profiles or user data. Fresh-install runtime acceptance remains distinct from portable builds and fixture tests.

Native hook discovery requires the Codex CLI. CI installs the tested version `0.173.0-alpha.4.1` explicitly on both supported platforms; it does not skip native discovery when the executable is absent.
