# opencode-acp-provider-plus

An OpenCode plugin that makes OpenCode an **Agent Client Protocol (ACP) client**. It starts ACP
agents such as Antigravity (`agy acp`) over stdio and registers each as a provider, so selecting one
of its models routes the turn to that agent, which runs with its own harness and tools while
OpenCode provides the session, history, and UI.

```text
OpenCode session ──▶ ACP language model ──▶ chat shim ──▶ ACP client (JSON-RPC/stdio) ──▶ agy acp
```

## Differences from opencode-acp-provider

This is a fork of [armedi/opencode-acp-provider](https://github.com/armedi/opencode-acp-provider) 1.1.5. Every
option of the original works unchanged. Most additions are also proposed upstream as pull requests.
Releases are published to npm from GitHub Actions, with provenance.

- [Attachments](#attachments): images and PDFs reach the agent.
- `reportUsage`: context usage shows in OpenCode ([plugin options](#plugin-options)).
- [Session modes](#session-modes): `/<server>:mode` switches between modes such as plan and accept-edits.
- [Agent detection](#agents): installed agents register without a `servers` entry.
- `excludeModels` hides models by id or wildcard, and a per-server `promptTimeoutMs`
  ([server options](#server-options)).
- Agents can schedule a check-in with OpenCode automations instead of waiting inside a turn
  ([tools](#opencode-tools-inside-acp-agents)).
- An agent's form questions open in OpenCode's question form (`elicitation`).
- Models an agent offers later appear without a service restart ([agent processes](#agent-processes)).
- An agent [follows the conversation](#switching-models-and-reverting) across model switches and reverts.
- A message sent while Claude or Codex works [joins the running turn](#messages-sent-while-an-agent-works) instead of
  cancelling it.
- A [state RPC](#state-rpc-for-gui-clients), used by the
  [opencode-acp-gui](https://github.com/spequer/opencode-acp-gui) status pill for OpenCode 2.6 Desktop.

To switch from the original, replace its entry in `plugins` and keep the options. Do not load both: they register
the same plugin and provider ids.

## Install

```sh
opencode plugin add opencode-acp-provider-plus
```

Or configure it directly:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-acp-provider-plus",
      "options": {
        "logLevel": "info",
        "servers": [
          {
            "id": "agy",
            "name": "Antigravity (ACP)",
            "command": ["agy", "acp", "--process-per-session"]
          }
        ]
      }
    }
  ]
}
```

`opencode reload`, then `opencode models | grep '^acp-'` should list `acp-agy/<model>` entries. Run
a turn with `opencode run -m acp-agy/<model> "..."`; add `#high` to pick a reasoning effort.

## setup

A server runs one shell command before its agent is first spawned. It is not specific to
installation: use it to install or update the agent, log in, prepare a config, or seed files. It runs
once per OpenCode server process; every location (including each worktree) and `opencode reload`
reuses the run, and a server restart runs it again.

```jsonc
{
  "servers": [
    {
      "id": "agy",
      // any command works, e.g. `agy update` or preparing a config file the agent reads at startup
      "setup": "agy update",
      "command": ["agy", "acp", "--process-per-session"]
    }
  ]
}
```

- Runs through `sh -c` in the home directory with OpenCode's environment.
- Identical commands share one run across the whole server process, even across locations; different
  commands run in parallel.
- A failure (non-zero exit, signal, or a timeout after five minutes) is logged with the end of its
  output and the agent still starts, so the command is never a hard dependency and an offline start
  works.
- Not counted against `initTimeoutMs`.
- An installed program must land on the `PATH` OpenCode inherits. A desktop app launched from the GUI
  may not see the shell's `PATH`; use an absolute path in `command` then.

## Agents

Tested with the plugin. A server entry gives an agent its launch command plus the agent-specific setting
below; every other section applies to all of them. Disabling an agent's own subagent and ask-user tools routes
delegation and questions through the MCP bridge instead of a second hidden agent loop.

With no `servers` configured, the plugin detects the agents installed on the OpenCode service's `PATH` and
registers them with default settings: `claude-agent-acp` (id `claude`), `codex-acp` (`codex`), `agy` (`agy`, with
`acp --process-per-session`) and `grok` (`grok`, with `agent stdio`). Each agent comes from the first absolute
`PATH` directory that provides it; relative entries are ignored, since they would resolve against a different
directory when the agent starts. On Windows an agent is found as `<name>.exe`, or as an npm global install (a
`<name>.cmd` shim with the package under `node_modules` beside it), which is started as `node <entry script>`
because a `.cmd` shim cannot be spawned without a shell; the `node.exe` next to the shim is preferred, as the shim
itself does. Installs that put the shim and the package elsewhere (pnpm, Bun, Volta) need a server entry.

Linux distributions and Homebrew's `grok` formula package an unrelated log parser under the same name, so a `grok`
that resolves to `/usr/bin/grok` or into `Cellar/grok/` is passed over and the search continues. If Grok Build
itself is installed there, add a server entry.

Set `"autoDetect": true` to add detected agents next to configured servers (a configured id wins), or `false` to
turn detection off. Command Code is not detected; configure it explicitly. Detection reads the `PATH` of the
OpenCode service, not of the shell a client runs in, and runs when the plugin starts: after installing an agent
or changing the service's environment, restart the service. The detected ids are logged at `info`, their commands
at `debug`. Add a server entry when an agent needs the settings below.

| Server | Command | Auth | Native orchestration tools |
| --- | --- | --- | --- |
| Antigravity (`agy`) | `["agy", "acp", "--process-per-session"]` | `agy acp --login` or `GEMINI_API_KEY` | `PreToolUse` hook |
| Claude Code (`claude`) | `["claude-agent-acp"]` | adapter's own login | `meta.claudeCode.options.disallowedTools` |
| Codex (`codex`) | `["codex-acp"]` | adapter's own login | `CODEX_CONFIG` env |
| Command Code (`cmd`) | `["cmd", "acp"]` | sign in with `cmd` itself | companion mod (automatic) |

### Antigravity (`agy`)

Ships its own ACP stdio server, so it needs no adapter package:

```jsonc
{
  "servers": [{ "id": "agy", "setup": "agy update", "command": ["agy", "acp", "--process-per-session"] }]
}
```

- **Session isolation.** `--process-per-session` isolates each session's worker process so the
  `opencode` MCP server keeps its name across sessions (and is required for injected HTTP MCP
  servers).

- **Model ids.** The session's `model` select lists base ids without the thinking level, while
  `agy models` appends it (`<model>-high`). Use the base ids the selector lists.
- **Reasoning effort.** Effort is not part of the model id: its `thought_level` select becomes the
  model variants, so `acp-agy/<base-id>#high` sets it. The levels differ per model (some add
  `xhigh`), and the orchestrator models offer none, so they show no variants and no effort is
  sent. A model's own levels replace the default model's list once it is first selected, and are
  cached. There is no `off` variant.
- **Mode.** Its `mode` select (`default`, `accept-edits`, `auto`, `plan`) is not a variant; pin it
  with the server's `mode` option. Permission requests in `default` mode go through `autoApprove`.
- **Questions.** `ask_question` reaches the client as a form elicitation (`elicitation/create`),
  which the plugin asks through OpenCode's question form, with single choice, multiple choice and
  typed answers. A dismissed or interrupted question tells `agy` the user skipped it. Leave
  `ask_question` out of any `PreToolUse` hook that answers `ask` or `deny`: a hook that answers `ask`
  for every tool, as some status integrations install, keeps the question pending forever.
- **Native orchestration.** `agy` keeps its own subagent family (`invoke_subagent`,
  `define_subagent`, `manage_subagents`, `swarm`, `run_workflow`), which runs outside OpenCode's
  sessions. `send_message` only talks to its native subagents, and `schedule` timers die with idle
  sessions. Its `permissions` block cannot gate these (it covers only `read_file`, `write_file`,
  `read_url`, `execute_url`, `command`, and `mcp`), so deny them by tool name in
  `~/.gemini/config/hooks.json` (every workspace) or `<workspace>/.agents/hooks.json`:

  ```json
  {
    "opencode-orchestration": {
      "PreToolUse": [
        {
          "matcher": "invoke_subagent|define_subagent|manage_subagents|swarm|run_workflow|send_message|schedule",
          "hooks": [
            {
              "command": "echo '{\"decision\":\"deny\",\"reason\":\"Use the OpenCode subagent tool instead.\"}'"
            }
          ]
        }
      ]
    }
  }
  ```

### Claude Code (`claude`)

```jsonc
{
  "id": "claude",
  "command": ["claude-agent-acp"],
  "meta": {
    "claudeCode": {
      "options": {
        "disallowedTools": [
          "Task", "AskUserQuestion",
          "EnterPlanMode", "ExitPlanMode", "EnterWorktree", "ExitWorktree",
          "ListAgents", "SendMessage",
          "CronCreate", "CronDelete", "CronList", "ScheduleWakeup",
          "PushNotification", "RemoteTrigger", "SendToProject", "SendToProjectContext", "DesignSync"
        ]
      }
    }
  }
}
```

Beyond subagents and questions, this list drops tools that do nothing useful under an ACP host:
plan mode (approval turns into an auto-approved permission request; use OpenCode's plan agent),
native worktrees (edits move out of OpenCode's snapshots; use `worktree_create`), peer-session
messaging, scheduling (idle sessions and processes close, so schedules die silently, and a firing
one starts a turn nobody sent), and Claude app features (push notifications, remote triggers,
projects, design sync). claude.ai connectors stay available.

The adapter accepts injected HTTP MCP servers, so `mcpTransport: "http"` works.

### Codex (`codex`)

```jsonc
{
  "id": "codex",
  "command": ["codex-acp"],
  "env": {
    "CODEX_CONFIG": "{\"agents\":{\"enabled\":false},\"tools\":{\"experimental_request_user_input\":{\"enabled\":false}},\"features\":{\"goals\":false,\"tool_suggest\":false,\"image_generation\":false}}"
  }
}
```

`features` turns off Codex goals (use OpenCode's goal loop), plugin-install suggestions, and image
generation (the plugin forwards text only). To drop individual ChatGPT apps, add
`"apps":{"<connector_id>":{"enabled":false}}`; the ids are in
`~/.codex/cache/codex_apps_tools/*.json` (`connector_id`).

Codex drops injected HTTP MCP servers, so keep the stdio transport. It does not advertise `/compact`,
so a manual `/compact` reports that it cannot compact on request.

### Command Code (`cmd`)

```jsonc
{ "id": "cmd", "name": "Command Code (ACP)", "command": ["cmd", "acp"] }
```

- **Auth.** Sign in with `cmd` itself; the plugin injects no credential. Use `env` to pass a key the
  agent reads, e.g. `{ "COMMAND_CODE_API_KEY": "..." }`.
- **Skills and native tools.** Handled by companion mods, automatically: `cmd` ignores ACP
  `additionalDirectories` and never applies the global `--skill` flag, and its docs mark `agent` as
  always allowed so `permissions.deny` cannot block it. With the MCP bridge on, the plugin appends
  `--mod` for [`no-native-orchestration.ts`](src/agents/cmd/mods/no-native-orchestration.ts) and
  [`opencode-skills.ts`](src/agents/cmd/mods/opencode-skills.ts), resolved from its own install
  location; `--safe-mode` disables all mods. The server entry needs no `--mod` and other `cmd` mods
  keep their tools. Verify by asking the agent to call its `agent` tool: it should report the tool as
  unavailable instead of delegating.
- **Runtime.** A launch such as
  `["bun", "/absolute/path/to/node_modules/command-code/dist/index.mjs", "acp"]` is recognized and
  keeps skill injection; use it if the agent repeatedly exits with native signals such as `SIGSEGV`.

Agent-specific code and companion files live under [`src/agents/`](src/agents/README.md).

## OpenCode tools inside ACP agents

ACP agents keep their own tools; what they lack is OpenCode's orchestration and UI layer. The plugin
serves that layer from a loopback MCP endpoint, passed to the agent in `session/new`, with one bearer
token per ACP session. Every tool is a 1:1 wrapper:

| Tool | Wraps |
| --- | --- |
| `models` | OpenCode's `models` tool (search, variants, pagination) |
| `subagent` | builtin `subagent` (native child session; async with native `<subagent>` wake) |
| `subagent_list` | List available OpenCode subagents with IDs and descriptions on demand, plus a `next` hint pointing to `subagent` |
| `question` | builtin `question` (native session form) |
| `todowrite` | builtin `todowrite` (only with `experimental.todo`) |
| `session_create` | `session.create`, then `session.prompt` when `prompt` is set (independent top-level session; rejects `mode: "subagent"` agents and points to `subagent`) |
| `session_list` | `session.list` |
| `session_get` | `session.get` (defaults to the calling session) |
| `session_prompt` | `session.prompt` (`delivery: "steer"` joins a running turn; `"queue"` follows up) |
| `session_context` | `session.context` (defaults to the calling session; bounded to recent items) |
| `session_wait` | `session.wait` (timeout does not cancel the session) |
| `session_interrupt` | `session.interrupt` |
| `worktree_create` | `worktree.create` for the calling session's project (returns the actual directory) |
| `worktree_remove` | `worktree.remove` |
| `automation_create` | `experimental.automation.create` with a prompt action back to the calling session (`delay`, `at`, `every` or `cron`; `delay` is sent as the host's relative `in N millis`). Lets an agent end its turn while long work runs, instead of waiting until `promptTimeoutMs` cuts the turn off. A check-in is delivered as a new message, so it cannot interrupt a turn that is still waiting. Shell actions are not offered, since they would run outside the agent's approval flow. Creating is not idempotent: after an interrupted call, list before retrying |
| `automation_list` | `experimental.automation.list` for automations the calling session created. The host hides one whose directory has automations turned off, and refuses the list when the session's current directory has them off |
| `automation_delete` | `experimental.automation.delete`, only for automations `automation_list` returns for the calling session |

The wrapped builtins (`subagent`, `question`, `todowrite`) assert their own permissions; when
`question` opens its form through the local server's form API instead, the plugin asserts the
`question` permission (resource `*`) first. The `automation_*` tools assert the permission of OpenCode's native tool of the same name (resource `*`), so a rule that denies `automation_create` covers ACP agents too. Cancelling a call while its approval prompt is open settles the call at once, but the prompt stays until it is answered or dismissed, since the plugin API cannot withdraw it; an approval given after the cancel changes nothing. The
`session_*` tools are normally client-only, so they assert a `session` permission on the target id:
reads default to the calling session, while reading another session, `session_wait`, `session_prompt`,
and `session_interrupt` need permission for that id, and `session_list` and `session_create` assert
resource `*`:

```jsonc
{ "action": "session", "resource": "*", "effect": "allow" }
```

`worktree_create` asserts a `worktree` permission on resource `*`, and `worktree_remove` on the worktree directory:

```jsonc
{ "action": "worktree", "resource": "*", "effect": "allow" }
```

MCP transport defaults to stdio, which runs `mcp-bridge.mjs` with `node` from `PATH`; set
`mcpRuntime` for another runtime, or `mcpTransport: "http"` for an agent that accepts injected HTTP
servers.

### Backstop

The MCP bridge automatically detects a compatible
[`opencode-backstop`](https://github.com/armedi/opencode-backstop) plugin. It exposes `backstop_check`
according to the same Backstop rules as a native OpenCode session; no ACP-specific Backstop setting
is needed. For example, `"activeModels": ["acp-codex/*"]` selects Codex models; use the exact OpenCode
`providerID/modelID` to select just one. A configured list restricts activation to matches, and
`includeSubagents` controls whether matching child sessions are included.

On matching turns, the ACP provider delivers the bundled `backstop` skill directly in the prompt
without needing `includeSystem` or a Codex plugin. Backstop is excluded from the shared skill mirror
so that nonmatching models never inherit the bundled workflow. The usual `mcp: false` and `skills`
settings still apply. Codex calls `mcp__opencode__backstop_check`; credentials and decision settings
stay in the OpenCode Backstop plugin.

## Skills

OpenCode registers skills in its own registry, out of reach of the ACP agent. Rather than bridging
OpenCode's `skill` tool, the plugin copies the usable skills into a temp directory and passes it to
the agent in `session/new`'s `additionalDirectories`, so the agent reads them with its own loader:

```text
<tmp>/opencode-acp-provider-skills-*/
└── .agents/skills/<id>/SKILL.md   # Antigravity and other .agents-compatible agents
```

Skills already living in `.agents/skills` belong to the agent and stay put.
Skipped: no description, `opencode/autoinvoke: false`, or an ID not portable lowercase kebab-case.
`"skills": false` on a server entry opts that server out; `"skills": ["opencode"]` at the plugin level allowlists specific skill IDs.

Native delivery runs no per-agent `skill` permission check, so a skill OpenCode hides from the current
agent can still reach the ACP agent: use `permissions` on the agent, `"skills": false`, or
`autoinvoke: false` where that matters. The mirror is rebuilt on plugin setup, so skills edited while
OpenCode stays open reach the agent after a reload.

## Commands

Agents advertise slash commands via `session/update → available_commands_update`; the plugin registers
them in OpenCode's palette namespaced by server id, because a command belongs to the agent, not to one
of its models:

```text
/agy:compact          Compact the conversation now (summarize history to free up the context window)
```

Arguments pass through verbatim: `/agy:compact focus on the migration` sends
`/compact focus on the migration` as the turn's prompt. Skills are skipped, since agents raise their
own skills as commands and forwarding them would duplicate every OpenCode skill. A command list is
per location, not per model, so all agents' commands are visible at once; running one on the wrong
provider fails with a message naming the agent to switch to. Set `"commands": false` to turn this
off.

### Session modes

For an agent that reports session modes (`session/new` → `modes`), the plugin adds `/<server>:mode`:

```text
/claude:mode plan            Switch this conversation to the agent's "plan" mode (id or name, any case)
/claude:mode                 Pick a mode from a form
```

The switch applies to the live ACP session and to any session the conversation opens later, overriding the
server's `mode` option. Mode changes the agent makes itself (`current_mode_update`) are followed. The command
is handled by the plugin, so it replaces an agent command of the same name.

## State RPC for GUI clients

The plugin registers an `acp-provider` RPC (`POST /api/rpc/acp-provider/<method>`, or `Server.RpcAsync("acp-provider", ...)`
from a GUI plugin, which needs the `server-write` capability) so a client can show and change a conversation's ACP
status:

| Method | Input | Returns |
| --- | --- | --- |
| `getState` | `{ sessionID }` | the state below |
| `setMode` | `{ sessionID, mode }` (id or name) | the state after switching, as `/<server>:mode` does |

The state is `{ sessionID, server, agent, connected, busy, modes, context }`: `server`/`agent` are null for a
non-ACP model, `modes` is `{ currentModeId?, availableModes }` or null, and `context` is the agent's last
`usage_update` occupancy `{ used, size? }` or null. A `stateChanged` event (`rpc.acp-provider.stateChanged` on the
event stream) carries the same shape whenever a turn starts or ends, the context occupancy changes, or the mode
changes. [opencode-acp-gui](https://github.com/spequer/opencode-acp-gui) uses it for a composer status pill.

## Agent processes

One process per agent is shared by every OpenCode directory (Antigravity and any agent that takes
the session `cwd`), so opening another directory does not start them again. Shared processes start
in the home directory (or `cwd`), and each session uses its own directory. After the last directory
releases an agent it keeps running for 60 s, so a reload reuses it. During a reload, a conversation
that the old plugin instance is still running is handed to the new one when its turn ends. Set
`"share": false` for an agent that serves one directory per process.

Discovered models and the per-model variants learned on first selection are shared across locations
and plugin reloads. Models that an agent starts to offer later, for example after you log in again,
are added when a location loads or starts a new ACP session. They, and the variants learned for them,
are shared only within the same session directory. With `"commands": false`, only a new ACP session
adds them. Models that an agent stops offering can stay listed until the service restarts.
Slash commands are discovered per location.

## Messages sent while an agent works

A message sent while the agent works reaches it at once. Agents that advertise `_session/steering`, such as Claude and
Codex, take it into the running turn, so a command that is still running is not stopped. OpenCode shows such a command
as still running, and its result under the message. The turn keeps its original `promptTimeoutMs`, however many
messages join it.

The turn is cancelled and the message sent as a new prompt when the agent has no such support, when a permission
prompt or question is waiting for an answer, or when the message is a slash command, picks another model or provider,
or follows a revert. It is also cancelled when OpenCode compacts the conversation before it delivers the message.

## Switching models and reverting

An agent keeps its own copy of the conversation in its ACP session, so a turn normally sends only the new message.
The plugin records how far each ACP session has followed the OpenCode conversation, also across restarts:

- **Another model answered in between.** When you switch back, the turns the agent was not part of lead the next
  prompt, marked as another model's. If that prompt is one of the agent's slash commands, they wait for the turn after.
- **You reverted messages the agent had seen.** ACP cannot remove them from a session, so the next turn opens a new
  one and replays the remaining conversation as text. What the agent held beyond that text, such as files it read, is
  not carried over. Antigravity 1.5.28 and later can instead copy its session up to the last answer that is left, with
  everything it held; the replay is used when that fails, or for turns answered before the plugin recorded such points.

Before opening a new session the plugin asks the OpenCode service whether the message is still stored, since a request
also leaves out compacted messages. When OpenCode does not run as its background service, it goes by the request alone
and misses a revert followed by a compaction, or of only the agent's reply. Reverting only a reply you had
interrupted is not noticed either way.

Antigravity cuts off the end of a message above 192,000 bytes. A longer prompt is sent to it in up to four parts: it
only reads the first ones, which takes a short turn each, and answers after the last. Older history beyond that is left
out. Stopping in between discards the ACP session, and the next message starts a new one.

Sessions opened by an earlier version are followed from their next turn on.

## Server options

| Option | Type | Meaning |
| --- | --- | --- |
| `id` | `string` | Required. Stable id. Becomes the provider id `acp-<id>`. |
| `name` | `string` | Provider display name. Defaults to `<id> (ACP)`. |
| `command` | `string \| string[]` | Required. Command that starts the ACP agent, e.g. `["agy", "acp", "--process-per-session"]`. |
| `setup` | `string` | Shell command run once before the agent is first spawned. See [setup](#setup). |
| `cwd` | `string` | Working directory for the agent process and its sessions. When unset, sessions use the OpenCode location, and the process starts in the home directory if it is shared across directories (else in the OpenCode location). |
| `env` | `object` | Extra environment variables for the agent process, including any API key the agent reads. |
| `share` | `boolean` | Share one agent process across OpenCode directories. Defaults to `true`. Set `false` for an agent that serves one directory per process. See [Agent processes](#agent-processes). |
| `models` | `string[]` | Optional allowlist of model ids to expose. When the filters leave none of the models the agent offers, it is asked again for about two minutes; after that a reload is needed. An agent without a model selector only exposes `default`. |
| `excludeModels` | `string \| string[]` | Model ids to hide, applied after `models`; `*` matches any run of characters, e.g. `["claude-*"]` (a single string is one pattern). Unlike an allowlist, it keeps models the agent adds later visible, applying the patterns at each discovery. It filters the models OpenCode lists, not what the agent can run. A hidden model is no longer selectable: a session that explicitly selected it reports it unavailable until another model is picked, and an OpenCode default `model` pointing at it falls back to OpenCode's usual default choice. The server's own `model` is still sent for requests that name no model, even when it is hidden. As with `models`, when no discovered model passes the filters the server reports an error, while a list registered earlier from cached models stays: the cache is only replaced by a discovery that leaves models. |
| `model` | `string` | Default ACP model for the server. If the agent has no ACP model selector, omit this or use `default`. |
| `effort` | `string` | Default ACP reasoning effort for sessions without a `#variant`, e.g. `low`, `medium`, or `high`. Per-model variants override this. |
| `mode` | `string` | ACP session mode applied to pooled sessions, e.g. `accept-edits`, `auto`, or `plan`. `/<server>:mode` overrides it per conversation. |
| `meta` | `object` | ACP `_meta` passed to `session/new`. |
| `autoApprove` | `boolean` | Auto-approve `session/request_permission` requests. Defaults to `true`. When `false`, each request goes through OpenCode's permission prompt (action `acp_tool`) and requests without an OpenCode session are denied. A question encoded as a permission request is never auto-approved and is declined instead. |
| `elicitation` | `boolean` | Offer form elicitation, so questions the agent sends as `elicitation/create` (Antigravity's `ask_question`) open OpenCode's question form. Defaults to `true`. The request message is shown with the first question, and `required`, `minLength`/`maxLength`, `minItems`/`maxItems` and the `email`/`uri`/`date`/`date-time` formats are checked: an answer that breaks them is asked again, up to three times, then cancelled. Forms OpenCode cannot ask, such as URL or nested ones, other formats, or a `pattern` (an agent-supplied regex could block OpenCode), and questions the session's `question` permission denies, are declined. |
| `promptTimeoutMs` | `number` | How long one ACP turn of this agent may run, overriding the plugin-level `promptTimeoutMs`, e.g. a longer cap for an agent that runs long jobs. It also bounds how long the plugin streams an unsolicited continuation (reaching it stops the stream; the agent is not cancelled). How long a session stays busy for a background command follows the plugin-level value. |
| `skills` | `boolean` | Expose OpenCode's skills through this agent's native skill discovery. Defaults to `true`. See [Skills](#skills). |
| `disabled` | `boolean` | Skip the server without deleting its configuration. |

## Plugin options

| Option | Meaning |
| --- | --- |
| `autoDetect` | Register the ACP agents found on `PATH` as servers (see [Agents](#agents)). Defaults to `true` when `servers` is empty and `false` otherwise; a configured server with the same id wins. |
| `logLevel` | `debug`, `info` (default), `warn`, or `error`. Debug logs also go to `$OPENCODE_ACP_PROVIDER_LOG` (default `opencode-acp-provider-<uid>.log` in the OS temp directory, truncated at 10 MB). |
| `includeSystem` | Include OpenCode's system message in the ACP prompt. Defaults to `false`; the agent uses its own instructions. Either way, the `<system-*>` blocks OpenCode puts in user messages (such as `<system-reminder>` and `<system-update>`) are always removed before the prompt reaches the agent. |
| `historyTurns` | Messages of history replayed into a brand new ACP session. Defaults to `16`, or `128` when [catching up or replaying after a revert](#switching-models-and-reverting). |
| `historyChars` | Characters of history replayed into a brand new ACP session. Defaults to `8192`, or `48000` when [catching up or replaying after a revert](#switching-models-and-reverting). Also caps the recent conversation a `/compact` summary keeps. |
| `maxSessions` | Pooled ACP sessions per location, including opening ones. Defaults to `32`. At capacity the least recently used idle session closes; if none is idle, a new conversation retries after a turn finishes. |
| `sessionIdleMs` | Idle time before a reused session closes. Defaults to `1800000` (30 minutes); `0` disables the sweep. |
| `allowPathsOutsideCwd` | Allow the agent's `fs/read_text_file` and `fs/write_text_file` outside the session directory. Defaults to `false`. |
| `maxFileBytes` | Largest file the client reads for the agent. Defaults to `16777216` (16 MB). |
| `maxBodyBytes` | Largest chat-completions body the shim accepts. Defaults to `33554432` (32 MB). |
| `outputLimit` | Output limit advertised for ACP models. Defaults to `32000`. |
| `initTimeoutMs` | How long one agent may take to initialize. Defaults to `20000`; a failed server is retried in the background under the same bound. |
| `requestTimeoutMs` | Timeout for the ACP handshake and control calls such as `session/new`. Defaults to `15000`; raise it for agents that start slowly. |
| `promptTimeoutMs` | How long one ACP turn may run, and how long a session stays busy waiting for a command the agent left running in the background. Defaults to `1800000` (30 minutes); `0` disables the cap. Values above `2147483647` (about 24.8 days, the timer limit) are clamped. A plugin reload lets streaming turns finish for the longest cap any enabled server has, with uncapped turns counted at 30 minutes. |
| `toolCallDisplay` | `inline` (default) shows finished ACP tool calls as transcript lines on the fallback chat-completions route when OpenCode cannot render native tool cards; `off` hides them. |
| `mcp` | Expose OpenCode tools to ACP agents through the MCP bridge. Defaults to `true`. |
| `reportUsage` | Report each turn's context usage to OpenCode. Defaults to `false`. When the agent sends `usage_update`, its last context occupancy is reported as prompt tokens with zero completion tokens so OpenCode's context meter matches ACP occupancy without turn-wide output or cache totals inflating it; otherwise the `session/prompt` result's counts are used. ACP models have no prices, so no cost is shown. |
| `commands` | Register the agents' own slash commands as namespaced OpenCode commands. Defaults to `true`. See [Commands](#commands). |
| `skills` | Mirror OpenCode's skills into the agents' native skill discovery. Defaults to `true`; `false` disables it, and an array such as `["opencode"]` is an allowlist. |
| `mcpTransport` | `stdio` (default) or `http`. Use `http` only for an agent that accepts injected HTTP MCP servers. |
| `mcpRuntime` | Runtime that executes the stdio bridge, e.g. `bun`. Defaults to `node` from `PATH`. |

## Sign-ins and external MCP servers

Each agent signs in on its own; the plugin holds no credentials for it. To pass an agent a key, set
it in that server's `env`.

In `session/new`, the plugin only supplies its own `opencode` MCP bridge; it does not forward
OpenCode's external MCP servers. Configure any additional MCP servers directly in the agent's own
MCP configuration (for example, `agy mcp add` / `~/.gemini/config/mcp_config.json`) so the agent
handles its own credentials and tool loading (such as Antigravity's native lazy loading).

## Attachments

Images and PDFs attached to a turn reach the agent. Each ACP model advertises `image` and `pdf` input, and the
current turn's attachments go out as the content blocks the agent reports in its `promptCapabilities`: `image`
blocks for images, `audio` blocks for audio, and `resource` blocks (base64 `blob`) for PDFs on adapters known to
parse them as native documents (`claude-agent-acp` 0.99+). Anything else is saved to an owner-only temporary
directory (`opencode-acp-attachments-*`, `0700` directory and `0600` files, cleaned up on exit) and referenced in
the prompt by path, which agents with file tools can open. Earlier turns replay as text, with an
`[attachment: ...]` marker where a file was attached.

## Limits

- ACP's `authenticate` method (OAuth-style sign-in) is unsupported, so an agent must be signed in
  before OpenCode starts it (e.g. its own `--login`, or a key in `env`).
- MCP subagents are bounded by OpenCode's `experimental.subagent_depth` (default `1`); raise it for
  deeper delegation.
- `session_context` returns up to roughly 60k characters; `session_wait` defaults to 45s and caps at
  120s.
- ACP models advertise an unknown context window, so OpenCode never auto-compacts them; each agent
  compacts its own reused session. A manual `/compact` never runs OpenCode's summary turn.
- Token usage is reported only with `reportUsage`, and models register with an empty cost list, so OpenCode
  shows no pricing or spend for them.
