# DSH Workbench

DSH Workbench provides 29 plugins for DeepSeek Harness 0.2.2-rc.3 and 0.2.2-rc.5. The collection includes session editing and deletion, workspace search and placement, role and worker governance, progress indicators, and macOS computer-use guidance. Browse the [package catalog](site/index.json) or the README in each package.

## Codex Workbench

The complete Codex 0.2.0 distribution lives in [`plugins/codex-workbench`](plugins/codex-workbench). It includes shared project memory and reminders, persistent weighted task progress with the original clock and controls in a side panel, verification evidence, local semantic search, and advisory Judge/task organization. Codex task state belongs to the Codex chat; only project memory is shared with DSH and Kilo. The Judge receives bounded context packets. DSH worker/model routing is host specific.

Use macOS or Linux with a POSIX shell and Node.js 24.9 or later. Windows hook installation is not supported. From this checkout:

```sh
npm ci --ignore-scripts --prefix plugins/codex-workbench
npm run build:codex
node scripts/install-codex-workbench.mjs
```

The installer registers a local Codex marketplace, installs the plugin and registers its user hooks. Review and trust those hooks in Codex Settings, then start a new chat. The repository also exposes a native marketplace at `.agents/plugins/marketplace.json`. The progress tool returns the persistent panel URL. Configure local Ollama and the optional Python Judge separately; credentials and private state are never shipped. See the [full runtime guide](plugins/codex-workbench/README.md).

The optional macOS independent memory-maintenance service is installed separately with `node scripts/install-codex-memory-reliability.mjs`; inspect its options before running it. This uses launchd and requires macOS. Publishing or testing this repository does not install that service.

## Conversation and research plugins

- [Side Chats](packages/dsh-side-chats/README.md) branches a question from selected conversation text.
- [Shared Memory](packages/dsh-shared-memory/README.md) reads and verifies existing project memory across DSH, Codex, and Kilo.
- [Task Organization](packages/dsh-task-organization/README.md) asks Clef whether a draft belongs in a different chat.
- [Memory Reminders](packages/dsh-memory-reminders/README.md) tracks decisions and milestones that need a verified memory update.
- [Maps](packages/dsh-maps/README.md) adds nearby place search and opens a DSH draft with the selected area.
- [Artifact Library](packages/dsh-artifact-library/README.md) searches delivered files across chats and adds file references to drafts.
- [Appshots](packages/dsh-appshots/README.md) annotates screenshots and attaches them to the current draft.

## Install

Use an existing compatible DSH profile, Node.js 24.9 or later, npm and tar. The installer selects 27 packages on Linux and adds the two native guidance plugins on macOS for a total of 29. The macOS guidance requires the upstream DSH CUA bundle.

Close DSH and try the installer with a disposable profile first. Run the command from the Workbench source checkout:

```sh
node scripts/install-profile.mjs /absolute/path/to/dsh-profile
```

The installer builds npm archives from the included artifacts, verifies the hashes, and stages all packages before updating the profile. It backs up the original manifest and patch in `.dsh-workbench-backup/`. Existing bundles and settings are preserved. For a previously packed release, pass the directory containing `archives.json` as the second argument.

For profiles with an existing `cordis.patch.yml`, reconcile the Governance and Judge entries with their package patches before launching. With the full collection installed, the Governance patch disables its bundled MCP Gate, Search Guard, Credential Router, Verification Ledger and Memory Viewer. The Judge patch disables its bundled Skill MCP Router, allows local inference and disables external inference. A blank patch gets these defaults during install.

## Optional services and data

- **Judge** uses a dedicated Python 3.12 environment. See the [Judge setup](packages/dsh-judge/README.md). Set `DSH_JUDGE_PYTHON` in DSH’s process environment. Configure any external judge route separately in DSH.
- **Workspace Index** defaults to local Ollama and the `embeddinggemma:300m` model. It builds and watches by default. Set `autoBuild: false` or `autoWatch: false` to control that behavior. To use a non-loopback endpoint, configure an HTTPS URL and set `allowExternalEmbeddings: true`. The endpoint receives eligible workspace text and search queries. The status card shows the destination.
- **Prompt Enhancer** sends plain-text drafts when the owner uses Enhance. The button identifies the provider. Configure provider credentials in DSH.
- **Chat Search** needs a separate installation of [DSH Chat Search MCP](https://github.com/federicobuilds/mcp-toolbox/tree/v1.0.0/servers/search/dsh-chat-search-mcp), its Python interpreter and absolute paths to the local index and sessions. Automatic refresh is off by default. The index is local private data.

Review each plugin’s configuration in DSH before enabling a model or local service. Workbench ships no credentials.

## Develop and verify

```sh
npm ci --ignore-scripts
npm run build
npm run verify
DSH_SDK_ROOT="$PWD" npm test
DSH_SDK_ROOT="$PWD" npm run test:smoke
npm run pack:release -- /absolute/path/to/release-archives
```

`npm run build` rebuilds the Message Edit host and client bundles from the included modified chat source. The smoke test installs the generated archives twice in a temporary profile, checks imports and verifies selected tools and services without model calls. To test against macOS Desktop’s embedded SDK, set `DSH_SDK_ROOT` to `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh`. The script reads the archive through Electron’s Node mode.

Use `DSH_TEST_OLLAMA=1` to include the live loopback embedding tests with a local Ollama model. For the optional Message Edit browser suite, see its [test instructions](packages/dsh-message-edit/VERIFICATION.md).

## Keeping the runtimes aligned

Keep DSH sources, their Codex counterparts and the relevant GitHub repository current in the same change. There is no scheduled sync job. Run `npm run sync:check` and `npm run test:sync`; use `npm run sync:engines` to refresh exact engine mirrors. Host adapters require explicit reviewed acceptance with a reason, rather than automatic overwrite. The manifest in `config/shared-engines.json` and vendor provenance distinguish exact mirrors, runtime adapters and npm dependencies. CI checks every push and pull request. See [source refresh notes](docs/source-refresh-2026-12-04.md). MCP sources use their own reviewed source-sync manifests in MCP Toolbox.

## Licensing

Workbench code is AGPL-3.0-only. The upstream DSH Chat code and bundled dependencies carry their own notices. See [LICENSE](LICENSE), [NOTICE](NOTICE), and [provenance](PROVENANCE.md).
