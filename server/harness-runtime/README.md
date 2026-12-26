# Main-chat automation

The Unreal app uses Harness inside its normal chat window. No Web UI, separate
task editor, Electron app or additional model starts. It uses the selected AI
provider/model and its normal billing. Ask for a file or action in Chat; created
files appear as download cards. Console commands show their exact arguments with
**Allow once / Reject** in Chat. **Stop** cancels the request/runtime, preserves
completed tool results and reloads the conversation before another turn.

**Settings > Automation** selects Harness or the classic tool loop, the time limit
(1?60 minutes, default10) and model-request limit (4?64, default24). Settings apply
to the next turn. Existing JS clients use classic unless requesting Harness;
Unreal sends `executionEngine: "harness"`. Disabling automation selects classic.
An absent optional runtime produces an install error; disable automation to use
classic chat without installing it.

## Context handling

Context tokens in Settings > Automation: 0 detects the selected model from the
configured provider's /models catalogue (cached five minutes); otherwise enter
the actual loaded window, especially for local servers. Metadata failure uses a
conservative32K fallback. Provider keys stay on that configured origin; redirects
are disabled. The runtime receives the detected capacity, preventing false32K
overflows for larger models. The current OpenRouter model reports1048576 tokens.

The gateway budgets system rules, tools, images, history and reserved output using
a conservative estimate. Complete oldest turns are omitted only from the outgoing
copy when needed; saved history remains intact. The latest request and active tool
pairs are protected. A current request too large to fit gets a clear error. No
additional summarization model call is made. Harness automatic compaction is off
in chat because it cannot see the app-injected prefix; the bridge rejects internal
summary/background prompts rather than streaming them to Chat or speech. Legitimate
runtime-context snapshots remain allowed. Output also reserves at most a quarter
of the model window. Token estimates are approximate; local context overrides must
match what the provider actually loaded.

## Existing app features

- Chat history, SOUL/personality, current rules, memory, images and attachments
  enter the actual provider context. Raw reasoning is retained separately from
  the public answer and never spoken.
- Answer text streams to Chat and the existing TTS pipeline. Tool activity appears
  in the status line; a new model step preserves nonempty public progress as an
  earlier bubble, then starts a fresh answer draft. Empty tool-only steps do not
  add blank bubbles. Private reasoning stays separate.
- Native tools, connected MCP tools, skills and native character outfits use the
  same handlers and configuration as classic chat. Their existing file/screen/MCP
  access policies still apply. Harness's shell sandbox does not wrap those handlers.
- Screen requests pause Harness for the app's normal capture/continuation flow.
  Image-view tools inject the actual image on the next model step.
- `write_workspace_file` creates text/code, including HTML, and publishes a real
  attachment. `read_workspace_file` returns a revision required for replacement;
  old download revisions remain immutable. `list_workspace_files` discovers files;
  `publish_file` attaches a supported file created with console tools.

## Storage, boundaries and limits

Conversation workspaces: `server/data/harness-prototype/workspaces/<conversation UUID>`.
The legacy root name is retained for compatibility. Harness home/profile/logs live
beside them. Published downloads use the existing `server/data/generated/<UUID>`
store. No personal model payloads are copied or linked into these workspaces.
Workspace files and Harness logs survive tasks; automatic workspace deletion is
not implemented. One runtime runs at a time. Startup on this laptop takes roughly
3?9 seconds warm and can take longer cold.

The optional runtime uses Harness's Windows workspace-write PowerShell sandbox.
Console commands follow the app's Ask/Allow/Deny policy. Ask offers exact one-shot
or workspace-session permission, with a two-minute prompt expiry; Allow persists
through settings. Extra writable roots clear session grants when the list changes.
See [WRITABLE_ROOTS.md](WRITABLE_ROOTS.md) for stable configuration and Windows limits.
Escalation and unregistered tools
are denied. Windows reads/network are not isolated, and hardlinks can alias files.
This is not a VM for untrusted programs. Structured file tools additionally reject
traversal, linked files/junctions and Windows special paths. Original tool schemas
are sent to the model and validated by AJV at the parent bridge, including bounds,
patterns and unions; formats remain the tool handler's responsibility.

The model gateway is ephemeral, authenticated and loopback-only. Provider secrets
stay in the parent backend and are removed from the child environment. Chat/approval
routes also require the app token; Harness execution requires a loopback client.
MCP tools receive cancellation signals. Existing native handlers may finish an
already-started side effect after Stop; the conversation waits for these outcomes
and retains them rather than pretending they were undone.

Output is capped at65536 tokens/model request (default8192); OpenRouter tuning is
retained within that cap. Text writes/reads <=1MiB; downloads <=20MiB and16/reply.
Activity retains60 bounded entries; task summaries retain64K text. The classic
loop's limits apply when automation is disabled. These do not limit provider cost
independently of the configured time/request limits.

## Install / remove

The pinned runtime is isolated from the backend's normal dependencies. Explain
why an install is needed before installing; do not install automatically from an
AI tool. From this directory:

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
```

Pinned: **@deepseek-ai/dsh0.2.2-rc.1** (upstream developer preview) and **ajv8.20.0**.
Harness needs backend Node **24.9.0 or newer** (tested 24.10.0). See
[WRITABLE_ROOTS.md](WRITABLE_ROOTS.md) for persistent extra folders, Windows
confinement support, installation and revocation. Generated profile.json is not
the permanent settings file.
The published dependency graph includes Web packages; only the ACP profile runs.
The existing PowerShell5.1 fallback needs no extra shell. Installed size here is
about747MiB, once per backend (about44MiB more than0.2.1-rc.2). To remove,
first disable Automation and stop tasks,
then remove only this directory's node_modules; keep its manifest/lockfile. Do not
remove backend node_modules, generated downloads or user workspace files.

## Code map

| File | Responsibility |
| --- | --- |
| `server/lib/toolCallLoop.js` | Shared context preparation; route classic/Harness execution. |
| `server/routes/chat.js` | Existing chat API, streaming, screen continuation and interrupted-history recovery. |
| `server/lib/harness/chat.js` | Canonical chat context, validated native/MCP bridge, image/screen handoff and tool results. |
| `service.js` / `transport.js` | Shared lifecycle, ACP transport, timeouts, approvals, cancellation and owned shutdown. |
| `gateway.js` / `modelStream.js` | Authenticated provider bridge, tool readiness, streamed public answer and reasoning capture. |
| `plugin.mjs` / `profile.js` | Synchronous tool registration, narrow runtime composition and shell approval guard. |
| `schema.js` / `files.js` / `settings.js` / `context.js` | Complete-schema validation, file artifacts and limits. |
| `server/routes/harness.js` | Local authenticated status/config/decision API; legacy task API retained for compatibility. |
| Unreal `UI/CompanionChatApproval.*` | Inline exact-command approval controls. |
| Unreal `UI/CompanionHarnessPanel.*` | Settings > Automation form. |
| Unreal `Core/CompanionSession*` | Streamed events, voice, decisions, Stop and automatic reload. |

`node --test tests/harness-context.test.cjs tests/harness-chat.test.cjs tests/harness.test.cjs` runs fast checks.
Set RUN_HARNESS_RUNTIME=1 for real runtime integration/sandbox checks against local
deterministic providers; HARNESS_TEST_ROOT selects a reusable test folder. These
make no paid calls and do not use personal conversations. Native mock-server.mjs
supports COMPANION_FIXTURE_HARNESS=1 for the same main-chat route/runtime. Reuse
DCA/Saved/CompanionImport/Shared; never duplicate model/executable trees per test.

Upstream: https://github.com/deepseek-ai/deepseek-harness . Read its SAFETY.md and
ACP/Windows sandbox documentation before broadening permissions. Git is managed
by the user; this integration does not stage or commit files.
