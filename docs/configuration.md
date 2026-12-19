# Configuration

`pi-subagents` reads optional JSON config from `~/.pi/agent/extensions/subagent/config.json`. This page lists every key, plus the environment variables and the settings-file keys that affect config resolution.

Settings-level keys (`subagents.defaultModel`, `defaultProvider`, `defaultThinking`, `defaultExtensions`, `defaultSubagentOnlyExtensions`, `defaultInheritGlobalContext`, `agentOverrides`, `machines`, `agentScanDirs`, `agentExcludeDirs`, `modelScope`, `disableThinking`, `disableBuiltins`, watchdog settings) live in Pi settings files, not this config file. `modelScope.agents.<name>` adds per-agent restrictions, `allow: ["inherit"]` permits the current parent model, and `allow: ["scoped"]` permits the parent session's scoped models (the parent model when the session is unscoped). See [models.md](models.md), [agents.md](agents.md), and [watchdog.md](watchdog.md).

## Project root resolution (settings)

By default, project settings resolve from the nearest parent directory that contains `.pi` or `.agents`, preserving existing nested-project behavior. Discovery stops at the user home directory, including when the home is reached through a filesystem alias such as a symlink or Windows junction, so home-level `.pi` and `.agents` remain user configuration rather than project configuration. In monorepos or git worktrees where an incidental nested `.pi` directory should not shadow the repository-level config, set this in the repository root `.pi/settings.json`:

```json
{
  "subagents": {
    "projectRootResolution": "git-root"
  }
}
```

`"git-root"` keeps package discovery, project agents, chains, and `agentOverrides` anchored to the git worktree root when that root also has Pi project config. A nested project can still opt back into nearest-root behavior by setting `"projectRootResolution": "nearest"` in its own `.pi/settings.json`.

## Extra agent scan directories (settings)

Add recursive user or project agent roots with `subagents.agentScanDirs` in Pi settings:

```json
{
  "subagents": {
    "agentScanDirs": ["~/.pi/flows/*/agents"]
  }
}
```

Entries support `~` expansion. A single `*` path segment expands one directory level, so package-like folders can each expose an `agents/` directory. Missing directories are ignored. Fixed user/project agent directories still win over same-name agents from scan roots.

## Excluded agent directories (settings)

Prune directory subtrees from recursive agent-definition discovery with `subagents.agentExcludeDirs`:

```json
{
  "subagents": {
    "agentExcludeDirs": ["~/.agents/plugins", "../.agents/plugins"]
  }
}
```

Entries are literal directory paths (no globs), supporting `~` and absolute paths. Relative paths resolve from the directory containing their settings file: the user agent config directory for user settings, or the project config directory (normally `.pi/`) for project settings. Thus `../.agents/plugins` in project `.pi/settings.json` excludes the project's legacy plugin subtree without excluding ordinary `.agents/*.md` agents.

User and nearest-project exclusions are combined for every discovery scope, including all-source diagnostics. They apply before traversal and definition reads; explicit scan roots, environment roots, and installed packages cannot re-include an excluded tree. Normalized and real-path containment also excludes symlink aliases without matching sibling directory prefixes. Settings changes invalidate cached discovery. Excluded agent trees are not fingerprinted; chain discovery keeps its own unchanged watches when it shares a directory. Skills, chains, and the extension's bundled builtin snapshot are outside this setting's scope.

## `modelResponseAliases`

In `~/.pi/agent/extensions/subagent/config.json` (top-level, not under `subagents`):

```json
{
  "modelResponseAliases": {
    "databricks-bedrock/ias-claude-opus-5": ["claude-opus-5"]
  }
}
```

Optionally accept exact response model IDs for an exact provider-qualified launch. Keys use the resolved `provider/model` ID without its thinking suffix; values are arrays of non-empty response ID strings. Alias matching is exact and case-sensitive, with no fuzzy or suffix matching. Empty arrays add no accepted IDs; malformed declarations fail config loading.

This is your explicit assertion that the declared response IDs identify the requested model, not proof from model output. It does not rewrite the outgoing model or provider route, or bypass verification for other routes. Foreground and background runs capture this declaration for launch and retain it on revival, including when no aliases were declared. Changing config affects new independent runs, not the retained declaration. Without a matching declaration, existing strict verification remains unchanged.

For a native Pi `model_verification_failed` where your proxy accepts `claude-haiku-4-5` but reports `anthropic.claude-haiku-4-5-20251001-v1:0`, independently confirm your proxy's mapping, then configure:

```json
{
  "modelResponseAliases": {
    "YOUR_PROVIDER/claude-haiku-4-5": ["anthropic.claude-haiku-4-5-20251001-v1:0"]
  }
}
```

Replace `YOUR_PROVIDER` with the resolved Pi provider ID. Keep the outgoing model alias unchanged. This native remedy already exists in v0.65.1; it does not infer equivalence from provider prefixes or dates. The built-in external `claude-code` adapter does not invoke this verifier or use this setting. If an external run shows this diagnostic, identify the installed version, resolved runner kind/adapter, and error location before applying a native remedy. Thanks to [sixtus](https://github.com/sixtus) for the concrete request-ID/response-ID example in [#1922](https://github.com/nicobailon/pi-subagents/issues/1922).

A local Pi child whose selected model is a virtual model (`pi.registerVirtualModel()`, such as a router) needs no alias. Its assistant messages name whichever physical model the router picked, so verification compares the child's selected virtual `provider/id` with the launch model instead, exactly. A different virtual selection fails, and `modelResponseAliases` does not override it.

## The subagent tools

Every session declares nine tools, plus `contact_supervisor` (a session that starts with codemode declares two of them; see below): `subagent` starts children, and `subagent_agents`, `subagent_status`, `subagent_steer`, `subagent_resume`, `subagent_stop`, `subagent_wait`, `subagent_reply` and `subagent_workflow` manage them. The [tool reference](tool-reference.md) lists their fields. Each tool declares every field it takes, with a fixed description, so its declaration is the same on every model and never changes during a session, except the last sentence of `subagent_wait`'s description in a session that started with codemode (see below). Parent and child sessions declare the same definitions. With `workflow-scripts` [disabled](#disabledfeatures), `subagent_workflow` is not registered. The tools are declared from the start, with no `subagents_enable` loader, so on models where 0.90 declared only that loader until the session delegated (those that take a new tool mid-conversation, such as Claude through GitHub Copilot) a session that never delegates now sends about 2,200 more tokens per request: on Claude Opus, 2,788 instead of 608.

The rarely used features have tools of their own that are not declared up front: `subagent_schedule`, `subagent_mission`, `subagent_lane`, `subagent_worktree`, `subagent_agent_edit`, `subagent_refine`, `subagent_watchdog`, `subagent_inspector`, `subagent_project`, `subagent_spawn_budget`, `subagent_child_command` and `subagent_dismiss`. When a parent session starts, pi-subagents adds Pi's `tool_search` to its active tools if Pi registered `tool_search` and at least one of these tools is registered. `tool_search` adds about 267 tokens per request. `subagent_agents`' description ends with one sentence that names these features and says to find their tools with `tool_search`. The model searches by what it wants to do, for example "schedule", and Pi loads the tools that match. One search loads up to eight of these tools at once: about 2,800 tokens on Claude (about 1,100 on GPT), once per session, read from the prompt cache afterwards. A tool whose feature is turned off is not registered; see [`disabledFeatures`](#disabledfeatures) and [`scheduledRuns`](#scheduledruns). Children get none of these tools.

Pi registers its built-in tool search by default; `--no-extensions`, or a `-builtin:tool-search` entry in Pi's settings, leaves it out. Then nothing could load these tools, so pi-subagents declares all of them when the session starts instead. They work like the nine tools and cost about 4,100 more tokens per request on Claude, read from the prompt cache after the first. To keep them off the request until they are needed, load the built-in with `-e builtin:tool-search` or remove that settings entry.

When Pi's codemode is active at a session's first request, the session declares only `subagent` and `subagent_wait` of the nine, plus `contact_supervisor`, about 1,050 tokens per request on Claude. Codemode scripts call the other seven, which stay out of the session's requests, and `subagent_wait`'s description ends with a sentence that names them and says scripts find their fields with `describeTool()` and the rarely used tools with `searchTools()`. Tool search and the rarely used tools work as they do without codemode, so the model can still load one and call it directly. It has to for the calls a script cannot make: `subagent_refine` and the actions the user confirms. The set is chosen at the session's first request, and a resumed or reloaded session keeps the choice its earlier requests show: codemode turning on later keeps all nine declared, because leaving them out at that point makes most providers re-read the whole conversation without the prompt cache. Codemode turning off declares them again, since nothing else could reach them. A child whose tools list `subagent` and `codemode` does the same. A fork keeps all nine declared and sends its parent's declarations first.

A child whose agent lists `subagent` in `tools`, or sets `allowNestedSubagents`, gets the nine tools (eight when workflow scripts are disabled), with the same definitions as its parent. Any other child gets `subagent_wait` only. In `tools`, `excludeTools` and capability ceilings, the name `subagent` stands for all nine, so agent files don't need to change.

A reply is the result of that call, plus the facts the next call needs: a foreground run that finished or paused names the call that continues it, for example `Run 1a2b3c4d is done. To continue it: subagent_resume({id:"1a2b3c4d", message})`; a fork launch reports the size of what the child got, and a reviewer launched with `context: "fork"` is told it usually works better with fresh context; a launch lists other runs working in the same folder; a writer launched with a `toolBudget` gets a warning; and a launch from a fanout child says to collect the result with `subagent_wait` before the child finishes. A background launch whose run could not be created or whose runner could not start ends its error with a line saying to retry the same call once and otherwise report the error to the user; refused calls and foreground launches don't get it. Replies carry no tips and no guide. `/subagents-guide` shows the packaged docs to you.

A call in the old shape is refused. `subagent` with `action` gets a message naming the tools that took over the actions, and `subagent` with `workflow` or `args` gets a message pointing to `tasks` and `subagent_workflow`. Any other unknown field is refused by Pi's own validation.

Wait for a run with `subagent_wait({ id })` only when the same turn needs its result; a finished run's completion wakes the session. Blocking waits return when a run needs attention, even when it is still working normally; `stopOnAttention: false` waits through that and still ends for a supervisor request, a finished run, the timeout (`timeoutMs`, default 30 minutes), user input, or abort. When the window elapses, the call returns a non-error `window_elapsed` result and the work keeps running. `nonBlocking: true` with an id returns a subscription token at once and wakes the session later; it needs a host with a UI context.

Codemode scripts can call every tool except `subagent_wait`. `tools.subagent(...)` and `tools.subagent_workflow(...)` return `{ runIds, background, text }`, so a script reads run ids without parsing text. A launch from a script always runs in the background, even for an agent whose frontmatter sets `async: false`, and `async: false` is refused. A script's `subagent_workflow` call needs `script` or `file`, since a script has no reply block to read. `subagent_refine` and any call whose [`authorityPolicy`](#authoritypolicy) decision is `"confirm"` are refused too, because they would wait for the user. Pi's `codemode.mode: "only"` setting hides the tools scripts can call from the model and lists them in codemode instead; `subagent_wait` stays a model tool.

The settings `toolActivation`, `toolDescriptionMode` and `waitTool` were removed. A config that still sets one fails to load, with a message naming what replaces it; delete the key.

## `pinToolDeclarations`

```json
{ "pinToolDeclarations": false }
```

Pi records each tool definition and prompt section a session declares, and declares any difference again before the next request; a changed definition makes the provider read the whole conversation again without its prompt cache. So by default (`true`) a resumed or reloaded session keeps the `contact_supervisor` definition it already declared, and only a session that never declared it gets the current one. This setting concerns only `contact_supervisor`. The nine subagent tools are not pinned: their declarations never change during a session, and a session from an older version takes them once, as an added tool change at the end of the conversation. On Claude through pi-claude that first request re-sends the earlier conversation without the prompt cache; on the other providers measured, only the new definitions are sent. With `false`, every parent session gets the current definitions (subagent children stay pinned). Restart Pi after changing it.

## `disabledFeatures`

```json
{ "disabledFeatures": ["watchdog", "panes", "preflight", "lane-metadata", "gates"] }
```

Removes feature groups you do not use. A listed feature's tools are not registered, and its fields are refused with an error naming this setting. The check covers the parent's tools, fanout children's tools, RPC, slash commands, prompt templates, scheduled launches, delegated launches, resumed runs whose saved launch enabled `share`, and workflow `runs.run`/`runs.all`/`runs.lanes` children, which are rejected before they launch. The nine tools' descriptions never change with this setting; only `workflow-scripts` removes a tool from them (`subagent_workflow`). RPC `ping` no longer mentions disabled features. Every `/subagents-guide` page starts with a notice: a topic lists what is disabled, and a section points to the `tool-reference` topic for that list. With `workflow-scripts` disabled, the notice also says to use `tasks` or `options.chain` on `subagent` instead. Nothing is disabled by default. An unknown or duplicate feature name fails config loading rather than silently re-enabling every feature.

| Feature | Tools not registered | Fields refused |
|---|---|---|
| `agent-management` | `subagent_agent_edit`, `subagent_refine` | |
| `watchdog` | `subagent_watchdog` | |
| `panes` | `subagent_inspector`, `subagent_project` | |
| `missions` | `subagent_mission` | `mission` and `missionId` in `options`; `missionId` on `subagent_schedule` |
| `lane-management` | `subagent_lane`, `subagent_worktree` | |
| `spawn-budget-grants` | `subagent_spawn_budget` | |
| `preflight` | | `preflight` in `subagent_workflow`'s `options` |
| `lane-metadata` | | `lane` in `options` |
| `gates` | | `gate` in `options` |
| `usage-budgets` | | `usageBudget` in `options` |
| `tool-budgets` | | `toolBudget` in `options` |
| `control-overrides` | | `control` in `options` |
| `extension-bindings` | | `extensionBindings` in `options` |
| `external-machines` | | `machine` in `options` |
| `session-sharing` | | `share` in `options` |
| `workflow-scripts` | `subagent_workflow` | none; `subagent` then takes `tasks` and `options.chain` without a script (see below) |

Disabling a per-call option removes only the per-call override. Configured defaults such as `toolBudget`, `usageBudget`, and `control` in this file still apply, the watchdog still follows its own settings, missions still attach automatically when [`missions`](#missions) enables them, and agents with a `machine` in their definition still run there. `share` is the exception: it has no configured default, so `session-sharing` removes the only path that uploads a session to a GitHub Gist. Operator screens that do not go through the subagent executor, such as `/subagents-admin`, are unchanged. Restart Pi after changing this setting. Disabled options and actions are rejected in every session.

### Chain and tasks without workflow scripts

`workflow-scripts` removes workflow scripts and named workflow resources from every entry point. `subagent_workflow` is not registered, and a script that still arrives from RPC `spawn` (`script` or `workflow`), `/prompt-workflow`, a saved schedule, or a delegated launch fails with an error that names the setting. Schedule inspection, pause, and delete still work, but `subagent_schedule` `op: "create"` cannot succeed because it needs a script. `/run` still works: it launches its one child directly. `subagent` takes two small inputs instead:

- `tasks: [{ agent, task, cwd?, model?, label? }, ...]` runs the children in parallel and returns their results in order.
- `options.chain: [step, ...]` runs steps in order. A step is `{ agent, task?, as?, cwd?, model? }` or a parallel group `{ parallel: [{ agent, task, cwd?, model? }, ...] }`. A group waits for all of its children. `cwd` and `model` are optional and apply to that one child.

A top-level `task` is the original request. Tasks can use three placeholders:

- `{task}` is the top-level `task`. Using it without a top-level `task` is an error.
- `{previous}` is the output of the previous chain step. For a parallel group, the outputs are joined in input order with a blank line between them. A chain step without `task` uses `{previous}`. The first step has no previous output, so it needs a `task` and cannot use `{previous}`.
- `{outputs.name}` is the output of an earlier sequential step that set `as: "name"`. Names are identifiers, and each name can be used once.

`tasks` items can only use `{task}`. Placeholders are replaced in one pass, so placeholder text inside an output is not replaced again. Other brace text stays as written. `options.chain` and `tasks` exclude each other and `agent`. Steps accept only the fields above, and inputs are limited to 64 items and 16 KiB. Child options such as `model`, `output`, `worktree` and `options.skill` apply to every child. If a child fails, the run fails: a chain stops after the failed step or group, `tasks` fails once every child has settled, and the error names each failed child. The results of the children that already finished are still returned. Without this setting, `tasks` runs as a parallel workflow and `options.chain` is refused.

## `inlineToolDisplay`

```json
{ "inlineToolDisplay": "summary" }
```

Controls the subagent tools' results shown inline in chat. The default, `"rich"`, shows live child activity and expands to detailed output. `"summary"` keeps the inline result at one stable row for running, completed, failed, stopped, and paused runs; it does not animate, show elapsed time, preview child output, or change when Pi's expand key is pressed. FleetView remains available for live progress and detailed inspection.

This is one result row **per tool call**, not one panel per run; the call heading remains. Separate `subagent_status` calls for the same run remain separate historical transcript entries. Summary mode neither merges those calls nor changes cross-extension ordering. For a compact chat plus one live editor surface, see [Reducing status display noise](observability.md#reducing-status-display-noise).

## `mainWindowRenderer`

```json
{
  "mainWindowRenderer": {
    "horizontalSpacing": 0,
    "compactResultMaxLines": 4
  }
}
```

Controls only the main chat call/result renderer of the subagent tools. It does not change child execution, orchestration, FleetView, artifacts, transcripts, or model-facing content.

`horizontalSpacing` is an integer from `0` to `4`. The default preserves current spacing. Set it to `0` to remove the extra spaces before compact result details and between parts of the call row.

`compactResultMaxLines` is a positive integer. It caps only collapsed rich-result rows and adds an expand hint when rows are hidden. Expanded output remains uncapped.

With `"summary"`, a tool result looks like this:

```text
✓ reviewer · completed
```

## `enableSlashCommands`

```json
{ "enableSlashCommands": false }
```

Set to `false` to register none of the pi-subagents slash commands (`/run`, `/subagents`, `/subagents-fleet`, `/subagents-watchdog`, `/prompt-workflow`, and the rest) and no [`foregroundDetachShortcut`](#foregrounddetachshortcut). The subagent tools, RPC, the async widget, and the extension's other features are unchanged. `/subagents-guide`, `/subagents-doctor` and `/subagents-models` go too, and no tool replaces them. Prompt templates whose frontmatter has `chain:` launch through `/prompt-workflow`, so they stop working too. Defaults to `true`. Restart Pi or run `/reload` after changing it.

The package's prompt shortcuts, such as `/parallel-review` and `/review-loop`, are Pi prompt templates, not commands, so this setting leaves them alone. The same goes for its `council-mode` skill and built-in agents. To turn them off, use Pi's package filter for prompts and skills and `disableBuiltins` for the agents, in Pi's `settings.json`. This turns off every prompt, the `council-mode` skill and every built-in agent:

```json
{
  "packages": [
    { "source": "npm:pi-subagents", "prompts": [], "skills": ["!council-mode"] }
  ],
  "subagents": { "disableBuiltins": true }
}
```

A `!` entry such as `"!review-loop.md"` drops one file, and `[]` drops all of that type. `subagents.agentOverrides.<name>.disabled: true` turns off one built-in agent instead of all of them ([agents.md](agents.md)). `pi config` toggles the package's prompts and skills interactively.

## `foregroundDetachShortcut`

```json
{ "foregroundDetachShortcut": "ctrl+b" }
```

Optionally binds a shortcut that detaches the active foreground single-subagent run without terminating it. The running foreground card shows the configured shortcut beside its live-detail hint. The default is unset, so pi-subagents does not reserve a global key.

Pi binds `Ctrl+B` to editor cursor-left by default. The extension shortcut takes precedence, but Pi reports the conflict at startup. To reserve the key without that warning, override the editor action in `~/.pi/agent/keybindings.json`:

```json
{
  "tui.editor.cursorLeft": "left"
}
```

## `orcaProgressTabs` (experimental)

```json
{
  "orcaProgressTabs": {
    "enabled": true
  }
}
```

Opt in to a best-effort Orca observer that creates one Orca terminal tab for each top-level subagent call and mirrors the run's live tool and assistant progress. Parallel and chain children share that one tab, with child section headers in the mirrored log. Tab titles use a persistent worktree-local sequence (`subagents · <run-label> · 1`, `... · 2`, and so on), so separate top-level calls do not reuse the same number. For the same worktree, `orca terminal create` runs one at a time in that sequence so observer tabs appear from left to right as `1`, then `2`, then `3`. This does **not** replace Pi as the runner: native Pi children keep the same lifecycle, status, control, artifact, and result paths. External CLI profiles also keep their existing runner and can mirror their stdout/stderr.

The integration is off by default and supports macOS and Linux. It is disabled on Windows. When enabled, `pi-subagents` looks for executable `orca` on `PATH`, or uses the executable path in `PI_SUBAGENT_ORCA_BINARY`. If no executable is available, Orca is not running, the cwd is not an Orca-managed worktree, or `terminal create` fails, the authoritative subagent still runs normally. Tab creation is deliberately best-effort and never changes the child result. A passive observer manifest is also written under `<worktree>/.pi/subagents/views/orca/` when possible so future view surfaces can discover the Orca tab without making Orca authoritative.

Set `enabled` to `false` (or remove the block) as a kill switch. In that state, `pi-subagents` does not invoke `orca` and creates no Orca tabs. The temporary mirror files contain child output, use private file modes where supported, and are removed shortly after the run finishes. Each mirror is capped at 1 MiB. The observer stops accepting progress when the cap or stream backpressure is reached and appends a truncation notice. The viewer removes terminal control sequences with parser state that persists across file reads. On completion, the viewer exits back to the Orca terminal's shell prompt; the tab and its terminal scrollback remain open until the user closes the tab. A successfully completed native Pi run with a recorded session ends with a safely quoted `rm -- <exact-session-path>` command; failed, stopped, timed-out, and sessionless runs do not show the removal command.

## `asyncByDefault`

```json
{ "asyncByDefault": false }
```

Workflow script calls use background execution when the request omits `async`. Set `asyncByDefault` to `false` to restore foreground-by-default behavior for tool launches that still use the internal single-run primitive. Callers can still force foreground with `async: false` unless `forceTopLevelAsync` is enabled.

## `autoResume`

```json
{ "autoResume": false }
```

Default `true`. When a session is reopened (`pi -c`, `pi --session`, `/resume`) or reloaded (`/reload`), its own async workflows that a Pi exit or a reload interrupted in the last 24 hours are resumed once, without delaying session start; set `autoResume` to `false` to resume them only by hand. A one-shot `pi -p` run does not auto-resume, so it does not wait on the workflow. See [Workflows](workflows.md).

## `sessionSwitch`

```json
{ "sessionSwitch": { "promptTimeoutMs": 60000, "timeoutAnswer": "take" } }
```

Bounds the **pi-subagents: switch sessions?** prompt that `/new`, `/resume`, `/fork` and `/clone` show while this session has queued or running background work, live nested children, undelivered results, or supervisor questions, so a switch nobody answers (an agent-initiated `/new` or handoff) does not wait forever. See [Workflows](workflows.md#switching-sessions-with-background-work).

- `promptTimeoutMs`: closes the prompt after this many milliseconds, in a TUI or over RPC. Unset or `0` waits for a keypress in a TUI, as before, and keeps RPC's built-in one-minute bound. The bounded prompt shows no countdown.
- `timeoutAnswer`: `"take"` (default), `"leave"` or `"stay"`, the same result as choosing **Switch and take the work**, **Switch and leave the work here** or **Stay here**. It is used only when an operator-set `promptTimeoutMs` expires. Dismissing the prompt before the deadline (Escape, ctrl+c) still cancels the switch, so an unattended bound never turns a keypress into an answer. RPC's built-in one-minute bound still counts as **Stay here**, because the host never chose an answer.

Sessions without a UI (`pi -p`, SDK sessions) never prompt and always hand the work over, so this setting does not change them.

## `runnerLaunchers`

```json
{
  "runnerLaunchers": {
    "net": ["nono", "run", "--profile", "net", "--"]
  }
}
```

Named command prefixes that wrap a background runner, for example to run some agents in a different sandbox from the parent. An agent selects one by name with `launcher: net` in its frontmatter; the runner then starts as `<launcher argv> <resolved runner command>`. Agents without `launcher` are unaffected.

- This key is read only from this user config file. Project settings, agent files, and tool calls cannot define a launcher command; an agent file can only name one defined here.
- Names must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`.
- Each value is a non-empty array of non-blank strings without NUL characters. It is passed to the operating system as an argument list, never through a shell, so quoting and whitespace inside an entry are kept as written.
- An invalid entry makes config loading fail with an error instead of falling back to defaults. If the file is not valid JSON at all, no launchers are defined, so every agent that names a launcher fails to launch.

See [Sandboxing background children with a launcher](agents.md#sandboxing-background-children-with-a-launcher) for the agent field, the requirements a wrapper must meet, and its limits.

## `defaultSubagentContext`

```json
{ "defaultSubagentContext": "fresh" }
```

Sets `fresh` or `fork` for every subagent launch that omits `context`. This global preference replaces each agent-level `defaultContext`. Explicit `context: "fresh"` or `context: "fork"` still wins.

With `"fork"`, the setting uses the existing implicit-fork behavior. A launch starts fresh when the parent session file or current leaf is not available. `"fresh"` starts fresh even when the selected agent defaults to fork. Scheduled runs continue to set fresh context explicitly. A runner or provider that does not support fork context keeps its existing rejection behavior.

## `fastServiceTier`

```json
{ "fastServiceTier": "ultrafast" }
```

Sets the OpenAI `service_tier` that `fast: true` requests for native children using Pi's OpenAI Responses or Codex Responses adapter: `"priority"` (default) or `"ultrafast"`. An explicit tier already on the request takes precedence. If this config file is invalid, a Fast launch fails instead of falling back to Priority. Whether the requested tier is available depends on the model and account. An explicit `fast: false` removes both `priority` and `ultrafast` from those children's requests, whichever this setting names (see [Fast mode](models.md#fast-mode)).

## `forkContext`

```json
{
  "forkContext": {
    "mode": "pruned",
    "model": "openai-codex/gpt-5.6-luna:max"
  }
}
```

Controls how resolved fork launches prepare the inherited session. The default `"full"` mode keeps the complete fork. `"pruned"` mode keeps inherited context exact while it fits the code-owned 64 KiB session budget. On overflow, the required `model` returns short JSON summaries keyed by stable item ids. Tool results spill first, then older assistant and tool context, and user text only when required. It applies to explicit `context: "fork"`, global and agent fork defaults, and `context: "profile"` when the selected profile resolves to fork.

Child-visible spilled items contain only the model summary and a stable `{ batchId, itemId }` recovery ref. Raw bodies and their digests, source entry ids, labels, sizes, and tool metadata go to a private `0600` sidecar next to the child session. This release does not add a recovery command or expose that payload to the child model.

Pruned forks keep the normal `parentSession` link, child cwd alignment, and fork thinking-block sanitization (a pruned fork rewrites inherited content, so its signed and redacted Anthropic thinking blocks are stripped; the child keeps its requested thinking level). Missing model or auth, invalid or incomplete summary JSON, budget overflow, recovery validation failure, and raw overflow leakage all stop the launch before child spawn. The extension never falls back to a full fork or refs-only context after a prune failure.

## `fleetView`

```json
{ "fleetView": false }
```

Controls the persistent, navigable FleetView. The default is `true`. Set it to `false` to hide FleetView without disabling status tracking, completion notifications, `/subagents-fleet`, or lifecycle events.

## `fleetViewPlacement`

```json
{ "fleetViewPlacement": "aboveEditor" }
```

Places the persistent FleetView either `"belowEditor"` or `"aboveEditor"`. The default is `"belowEditor"`; invalid values fall back to `"belowEditor"`.

## `fleetKeybindings`

```json
{
  "fleetKeybindings": {
    "pageUp": ["u"],
    "pageDown": ["d"],
    "selectFirst": ["g"],
    "selectLast": ["G"]
  }
}
```

Customizes only the full Fleet inspector opened by `/subagents-fleet` or FleetView inspection. It does not change Pi's global keybindings or the compact persistent FleetView.

Each action accepts a non-empty array of key strings. Configured actions replace their defaults. Unset actions keep the defaults: `selectUp` is `up`/`k`, `selectDown` is `down`/`j`, `scrollUp` is `K`, `scrollDown` is `J`, `pageUp` is `pageUp`, `pageDown` is `pageDown`, `selectFirst` is `home`, `selectLast` is `end`, `toggleTools` is `x`/`X`/`ctrl+o`, `refresh` is `r`/`R`, `steer` is `s`, `stop` is `D`, `inspect` is `H`, and `close` is `escape`/`ctrl+c`/`q`.

Prompt modes keep their fixed keys. For example, `Esc` still cancels steer text or stop confirmation even when the Fleet-level close binding is changed.

## `asyncWidget`

```json
{ "asyncWidget": true }
```

Controls the under-editor widget for active background runs. It defaults to `true`, including when FleetView is enabled, so active work remains visible after reload. Set it to `false` to hide this widget while keeping FleetView available.

## `asyncWidgetCollapsed`

```json
{ "asyncWidgetCollapsed": true }
```

Starts each newly mounted under-editor async widget in its one-line folded state. It defaults to `false`. A header click still toggles the widget, and the folded state still resets when the widget is removed or Pi reloads.

## `asyncWidgetLayout`

```json
{ "asyncWidgetLayout": "rows" }
```

Sets the layout of the unfolded under-editor async widget. Defaults to `"adaptive"`; valid values are `"adaptive"` and `"rows"`.

`"adaptive"` gives each run its own detail rows while the terminal has room, and switches to one line per run on a short terminal. Runs that leave the card free their rows, so once the detail rows fit again it returns to them, the way a fresh session would show the runs that remain. `"rows"` shows a header line and one line per run even when the terminal has room for detail rows. It uses no more rows than the adaptive layout may: runs that do not fit are counted on a `+N more` line, and a workflow's lanes fill any rows left over. In both layouts, a header click and `asyncWidgetCollapsed` fold the widget to its count line, and Pi's expand key shows the detailed layout.

## `programStatus`

```json
{ "programStatus": false }
```

Reports each background run's state to the terminal with [OSC 7501, the Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status), so a terminal that supports it (Ghostty and Rex, for example) can show which runs are working, waiting on you, finished, or failed. It defaults to `true`; set it to `false` to send nothing. Terminals that don't support OSC 7501 ignore it, so turn it off only if your terminal prints unknown escape sequences.

Reports are sent only from an interactive TUI session whose standard output is a terminal and whose `TERM` is not `dumb`, and only when a record changes. `PI_PROGRAM_STATUS=0`, Pi's own switch for its OSC 7501 reports, turns these off too. Each run gets its own record under `subagents/`: `subagents/<run>` for a run, where `<run>` is the first 12 characters of its run id, and `subagents/<workflow-run>.<key>` for a background workflow child. A key made only of letters, digits, `_`, `+` and `-`, and at most 19 characters long, is used as is; any other key becomes its first 12 characters (other characters replaced by `-`) plus a short hash of the full key, so different keys never share an id. Workflow children are siblings of their workflow's record, not nested under it, so clearing a finished workflow never removes a running child. The root record belongs to Pi itself, so this extension never writes it.

| Run | Reported state |
|---|---|
| queued or running | `working` |
| running, with a `contact_supervisor` question the parent left unanswered when it finished its turn | `blocked` (`kind=question`) |
| complete | `done` |
| failed, partial, or rejected | `error` |
| stopped or paused | `idle` |

Each record's `title` is the agent names or workflow key, and its `msg` is the current tool while working, or the outcome. Neither includes the task text. Finished runs keep their `done`, `error`, or `idle` record after they leave the async widget, for as long as they are in Fleet's recent history (the last 20 finished runs). Records of runs this session no longer tracks, for example after switching sessions, are cleared. At most 64 records are shown: running and waiting runs first, then finished ones, most recently updated first; older finished records are cleared to make room. When the extension is reloaded or the session is replaced, it clears every record it sent and the new session reports the runs it still tracks. Pi reports its own state on the root record and clears every record, these included, when it quits, suspends with Ctrl+Z, or opens an external editor. After a suspend, this extension sends its records again; after an external editor, each record comes back the next time it changes. Foreground runs are not reported, and tmux drops these sequences unless you configure passthrough.

## `activeRunsPrompt`

```json
{ "activeRunsPrompt": true }
```

Adds a short `active_subagents` section to the parent's system prompt while this session has queued or running background runs, so the model remembers work it launched earlier instead of starting it again. Off by default. Each run gets one line, for example `- <run id> researcher (chain, step 2/3)`, built from in-memory run state with no file reads; at most 10 runs are listed, then a `+N more` line. The line holds only the run id, agents, mode, and chain step (task text is redacted at launch), so the section changes only when a run starts, finishes, or moves to another chain step. Pi sends such a change as a mid-conversation system update where the provider supports it; on other providers it rebuilds the system prompt, so the prompt cache starts over on those turns. Nothing is added when no run is active.

## `resultScanLogging`

```json
{ "resultScanLogging": "activity" }
```

Controls how slow result-index scans are logged. Defaults to `"activity"`; valid values are `"all"`, `"activity"`, and `"off"`.

The watcher logs `Subagent result scan inspected … scheduled …` through `console.error` whenever a result-index scan passes the slow threshold (500ms). With `"activity"` (default), it logs only scans that inspected or scheduled actual work. Use `"all"` to log every slow scan, including the periodic healthy rescan that inspects zero files while no async runs are pending, or `"off"` to silence slow-scan logging entirely. `"off"` does not disable result delivery or the watcher itself, only its slow-scan log line.

## `forceTopLevelAsync`

```json
{ "forceTopLevelAsync": true }
```

Forces depth-0 internal single, parallel, and chain runs into background mode and bypasses launch UI by forcing `clarify: false`. Nested calls keep their own inherited settings.

## `timeoutMs`

```json
{ "timeoutMs": 3600000 }
```

Global default runtime deadline, in milliseconds, for subagent runs. It replaces the built-in 30-minute deadline of foreground launches (single, parallel, chain, and workflow scripts), and it gives plain single-agent background runs a deadline, whenever no call-level `timeoutMs`/`maxRuntimeMs` applies. For single-agent launches, selected agent frontmatter `timeoutMs` still wins. Expiring this run-level deadline is terminal.

With no deadline from the call, the agent or this setting, a background run in an interactive session keeps running. Every 30 minutes while it runs, the parent session gets a check-in such as `worker 1a2b3c4d has been running 30 min. Check it: subagent_status({id:"1a2b3c4d"}); steer or stop it if it's stuck.` The check-in is only a reminder: it doesn't stop the run or mark it as needing attention, and blocking waits keep waiting. It comes through the run's control notices, so `control.enabled: false`, or a `control.notifyOn` without `active_long_running`, turns it off. A session without a UI (`pi -p`, or a child session launching its own subagents) has no one to answer a check-in, so its background runs keep the 30-minute deadline. Foreground runs block the parent's tool call, so they keep theirs too.

A run's deadline does not count time a child spends waiting for its supervisor's reply to a `contact_supervisor` decision or interview, or to an `intercom` ask; `progress_update` does not pause it, and the overall deadline of a workflow script stays wall-clock.

This deadline bounds the whole run. The wait for a single model response is bounded separately by Pi's `httpIdleTimeoutMs` setting (default 300000; `0` disables it), which Pi applies both as the SDK request timeout and as the undici header/body idle timeout. Detached async runners read the same setting from `~/.pi/agent/settings.json` and the project `.pi/settings.json` for their own HTTP dispatcher, so a local model that queues or prefills for longer than five minutes needs `httpIdleTimeoutMs` raised or disabled in Pi settings, plus a `timeoutMs` long enough for the run.

In a non-interactive session (`pi -p`), the same value is how long Pi stays open at the end of a turn waiting for background subagent work to finish. When it is unset, Pi waits 30 minutes, then fails and exits if that work is still running.

Composite async runs (async chains, parallel tasks, and scripted workflows) stay unbounded at the top level by design. Each child is its own run and takes its agent's `timeoutMs`, else this value, else the background default above. Must be a positive integer no greater than `2147483647` (the largest delay a Node.js timer can honor, roughly 24.8 days); invalid or out-of-range values are ignored and the built-in defaults apply.

## `toolTimeoutMs`

```json
{ "toolTimeoutMs": 600000 }
```

Optional hard per-tool-call deadline in milliseconds. When configured, a child that emits `tool_execution_start` but not `tool_execution_end` is terminated with `timedOut: true` and a tool-specific error. The effective value is resolved per child: explicit `subagent` call value, then agent frontmatter, then this config value, then `PI_SUBAGENT_TOOL_TIMEOUT_MS`.

Without a configured value, Pi still applies a five-minute hard timeout to known-fast built-in tools: `read`, `grep`, `find`, `ls`, `edit`, `write`, and `structured_output`. Long-running tools such as `bash`, custom tools, and MCP tools do not get a hard default. They get the normal open-tool attention notice after [`control.activeNoticeAfterMs`](#control) and remain bounded by the run-level deadline.

The tool timer tracks each active `toolCallId` separately and never extends the run-level deadline: when the remaining run budget is shorter, the ordinary run-level timeout wins. `contact_supervisor`, `intercom`, and `subagent` are exempt because their legitimate purpose can be to wait for a human, supervisor, or background run. Use hard tool timeouts only for wedge protection; an elapsed timeout is not a mutation-safe boundary. Configured values must be positive integers no greater than `2147483647`; invalid or out-of-range values are rejected with a visible error rather than silently ignored.

## `checkpointBeforeDeadlineMs`

```json
{ "checkpointBeforeDeadlineMs": 300000 }
```

Global default for the async single-agent `checkpointBeforeDeadlineMs` launch option. When an async single-agent run has a run-level deadline, the runner issues a best-effort "checkpoint and stop" steer to the child this many milliseconds before that deadline: finish the current tool call, report changed files, build/test state, remaining work, and commit/PR state, and start no new work. The steer uses the normal steering lifecycle at the child's next tool boundary, so its receipt (requested, routed, delivered) is visible in run status and events, and the ordinary `timeoutMs` kill still applies if the child does not stop.

An explicit `subagent` call value wins over this default. Choose a value at least as long as the child's longest expected tool call; a steer cannot land inside one. When the deadline leaves less than one second of run time before the checkpoint, the checkpoint is disarmed and the run behaves as if the option were absent. The global config value must be a positive integer no greater than `2147483647`; invalid values fail config loading rather than silently disabling the checkpoint.

## `control`

```json
{ "control": { "needsAttentionAfterMs": 120000, "activeNoticeAfterMs": 600000 } }
```

Sets when a child is marked as looking stuck (`needs_attention`) or as long-running (`active_long_running`). A mark shows in run status, the async widget, FleetView, and a foreground run's live progress. Marks are only signals: they never stop, pause, or time out a run. Every field is optional.

| Field | Default | What it does |
|---|---|---|
| `enabled` | `true` | `false` turns off these marks and every notice for the run, including the 30-minute check-in described under [`timeoutMs`](#timeoutms). |
| `needsAttentionAfterMs` | `60000` | A child that has finished its first model response, has no tool open, and shows no activity for this long is marked `needs_attention`. The default grows with the child's thinking level (see below). |
| `activeNoticeAfterMs` | `240000` | Once a child has run this long, it is marked `active_long_running`. A single tool call open this long marks the child `needs_attention`, once per call; `contact_supervisor`, `intercom`, and `subagent` calls are exempt, because they may be waiting on purpose. |
| `activeNoticeAfterTurns` | off | Also mark the child `active_long_running` once it has finished this many model responses. |
| `activeNoticeAfterTokens` | off | Also mark the child `active_long_running` once it has used this many tokens in total. |
| `failedToolAttemptsBeforeAttention` | `3` | Mark the child `needs_attention` after this many failed file-changing tool calls in a row, such as `edit`, `write`, or a bash command that writes files. A successful file-changing call, or more than five minutes between failures, starts the count again. |
| `notifyOn` | both | Which marks are passed on to `notifyChannels`: `active_long_running`, `needs_attention`. A mark left out still shows in status but sends nothing; without `active_long_running`, the 30-minute check-in is not sent either. `[]` sends none. |
| `notifyChannels` | `event`, `async`, `intercom` | Where passed-on marks go. `event` posts the parent notices described below. `intercom` also sends `needs_attention` marks to the supervisor when the [intercom bridge](#intercombridge) is active. `async` does nothing on its own: with only `async`, a background run still writes the event to its `events.jsonl`, but no notice is sent. `[]` sends nothing. |

A child is marked `active_long_running` at most once, by whichever of the time, turn, or token thresholds is reached first.

Only a background run, including a child of a background workflow, posts notices in the parent session, and only for two things: a `needs_attention` mark and the 30-minute check-in. Each notice wakes the parent. An `active_long_running` mark posts nothing. A foreground run posts no notices: its marks show in its live progress and status.

When `needsAttentionAfterMs` is not set anywhere, the 60-second default is multiplied by the child's thinking level: ×2 at `medium`, ×5 at `high`, and ×10 at `xhigh` or `max`, so an `xhigh` child gets 10 minutes. Other levels keep 60 seconds. Setting `needsAttentionAfterMs`, in this file or on a call, turns this scaling off: the value you set applies at every thinking level.

A call's `options.control` (see [tool-reference.md](tool-reference.md#launch-options)) overrides these values one field at a time; fields it leaves out come from this file, then from the defaults above. A workflow's `options.control` applies to every `runs.run` and `runs.all` child, and a child's own `control` overrides it one field at a time. In this file, a number that is not a positive integer is ignored and the default applies. `disabledFeatures: ["control-overrides"]` removes the per-call option, and this file still applies.

There is no `control` field in agent frontmatter or `subagents.agentOverrides`. To use different values for one agent's runs, pass `control` on the calls that launch that agent, or launch them from a workflow whose top-level `control` sets the values.

## `globalConcurrencyLimit`

```json
{ "globalConcurrencyLimit": 20 }
```

Caps simultaneously running children inside one run, including durable legacy multi-child runs and workflow script launches through `runs.run`/`runs.all`. Queued workflow children retain their stable keys and begin when a running sibling releases capacity. The default is `20`. The value must be a positive integer; an invalid value fails config loading.

Top-level workflow calls (inline, file-backed, or named) may set a positive safe-integer `globalConcurrencyLimit` to override this value for that workflow. The override is workflow-only and is not forwarded to child calls.

## `maxSubagentSpawnsPerSession`

```json
{ "maxSubagentSpawnsPerSession": 100 }
```

Optionally caps the total number of child subagent launches during one parent session, including completed and failed children, parallel task counts, static chain steps, and bounded dynamic fanout children. Sessions are unlimited by default. Set this value to `0` to disable a configured cap. `PI_SUBAGENT_MAX_SPAWNS_PER_SESSION` overrides the config for a process and follows the same positive-cap/zero-unlimited semantics.

`subagent_status`, fleet status, and `/subagents-doctor` show used, effective limit, remaining capacity, grants, and the remaining grant allowance for this budget. After all children settle, the root interactive parent can call `subagent_spawn_budget({ additional: 10 })`, and the user confirms the native prompt. Grants are additive: they never erase cumulative usage, are rejected for unlimited sessions and child/headless callers, and total granted capacity cannot exceed the original configured cap. Compaction remains part of the same logical parent session and does not reset usage or grants; starting a new parent session does.

## `maxSubagentSpawnsPerRun`

```json
{ "maxSubagentSpawnsPerRun": 64 }
```

Caps cumulative logical child admissions in one top-level run tree. The default is `64`. `PI_SUBAGENT_MAX_SPAWNS_PER_RUN` overrides the config when it is a positive integer. Invalid, zero, or missing values fall back to the configured positive value or `64`.

Inline or file-backed top-level workflow calls may set a positive safe-integer `maxSubagentSpawnsPerRun`; it overrides the environment and config for that workflow. Inherited nested budgets remain authoritative, and the override is not forwarded to child calls.

The budget counts single launches, expanded `tasks`/`count`, static chain steps and parallel groups, actual dynamic `expand` items, appended chain steps, workflow children, and nested child calls. Static and materialized dynamic groups are admitted atomically. Retained-child resume reuses the original logical child claim. Claims are never released or refunded. This cap is independent from the session-wide cumulative spawn budget and `globalConcurrencyLimit`.

## `maxActiveAsyncRunsPerSession`

```json
{ "maxActiveAsyncRunsPerSession": 4 }
```

Optionally caps concurrently active top-level async runs owned by one parent session. Unset or `0` keeps the existing unlimited behavior. A positive integer reserves one slot before an async single, parallel, chain, or workflow creates run artifacts or starts children. Foreground runs and nested/workflow children do not reserve another slot.

Queued, running, paused, and needs-attention runs retain capacity. Runner-backed slots release only after terminal logical state and matching observed process-terminal proof from #1030. Missing, malformed, or unknown cleanup proof retains the slot. A terminal async workflow releases after its controller is gone and every launched child is accounted for: awaited foreground children are covered by workflow settlement, while actual background children still require observed process-terminal proof. Three cases release without that proof: a run whose runner failed before child startup, recorded as `not-started` with an error; an async workflow child whose launch failed before any runner existed, recorded as a failed roster step with an error and no status or runner files in its run directory; and the abandoned-slot policy below. Resume transfers the source slot without a second charge. Dismissal and history cleanup do not release capacity.

When the runner is gone but process cleanup proof remains unknown, configure a bounded policy reclaim under `capacity.abandonedSlotReleaseAfterMs`:

```json
{ "maxActiveAsyncRunsPerSession": 4, "capacity": { "abandonedSlotReleaseAfterMs": 1200000 } }
```

The default is `1200000` milliseconds (20 minutes). For a top-level run, the policy releases only a failed terminal run whose runner PID is dead and whose last activity is older than the threshold (workflow children follow the rule below). A live or unknown PID, a top-level run in a non-failed terminal state, a recent run, or missing activity timestamp retains the slot. Set the value to `false` to keep strict retention. Valid configured durations range from 5 minutes through 24 hours. Policy release is reported as `abandoned-timeout` with `processProof: unknown`; it is not observed process-terminal proof and may reclaim capacity while an orphan child still exists.

A terminal workflow whose controller is gone uses the same policy when async children lack proof: the workflow must have ended longer ago than the threshold, and every async child without proof must be a terminal run (failed, stopped, complete, partial or rejected, but not paused) with a dead runner PID in this PID namespace and old activity. A stopped or completed child counts too, because a child whose launching Pi process is gone never gets observed proof however it ended. Any other child without proof keeps the slot. The release event lists those children and their states under `abandonedChildren`.

This limit bounds current top-level async load. It is separate from cumulative `maxSubagentSpawnsPerSession`, `maxSubagentSpawnsPerRun`, and `globalConcurrencyLimit`.

`subagent_status`, fleet status, and `/subagents-doctor` show used, effective limit, and remaining active capacity. Static chains and parallel calls fail before creating run artifacts or starting partial work when their declared capacity cannot fit. Later retries or unbounded dynamic work are not guaranteed by that preflight.

## `scheduledRuns`

```json
{ "scheduledRuns": { "enabled": false, "maxPending": 20 } }
```

Durable schedules are enabled by default and stored per project under `.pi/subagents/schedules/<id>/`. See [missions.md](missions.md#schedules) for usage. Setting `enabled` to `false` also leaves the `subagent_schedule` tool unregistered and rejects `schedule.*` actions from every other entry point. Saved schedules are kept and become manageable again when you re-enable schedules.

Set `storeRoot` to keep durable schedules outside project repositories. It must be an absolute path or a `~/` path, which expands from the user home directory. Each project is stored under a hash of its resolved working directory, so projects do not share schedules.

```json
{ "scheduledRuns": { "storeRoot": "~/.local/share/pi-subagents/schedules" } }
```

When `storeRoot` is omitted, schedules remain at `<cwd>/.pi/subagents/schedules`.

## `parallel`

```json
{
  "parallel": {
    "maxTasks": 12,
    "concurrency": 6
  }
}
```

`maxTasks` defaults to `8`; `concurrency` defaults to `4`. Per-call `concurrency` takes precedence.

## `defaultSessionDir`

```json
{ "defaultSessionDir": "~/.pi/agent/sessions/subagent/" }
```

Session directory precedence is: `params.sessionDir`, then `config.defaultSessionDir`, then a directory derived from the parent session. Sessions are always enabled. A forked child (`context: "fork"`) follows the same precedence: when `params.sessionDir` or `defaultSessionDir` is set, its copy of the parent session goes to `<dir>/<run id>/forks/<run id>/`, inside the run's own folder; otherwise it goes to `<parent session file without .jsonl>/forks/<run id>/`. A nested fork launched with a `sessionDir` outside `defaultSessionDir` and the parent session's folder can't be resumed, the same as a fresh nested child launched that way.

## `singleRunOutputBaseDir`

```json
{ "singleRunOutputBaseDir": "~/.pi/subagent-outputs" }
```

Routes relative `output` paths for single-agent `/run` calls under this directory. Absolute per-call or agent output paths are still used as-is. When unset, relative single-run outputs go under the run's output artifact directory instead of the project root.

## `maxSubagentDepth`

```json
{ "maxSubagentDepth": 1 }
```

Controls nested delegation when no stricter limit is inherited from the launching child's runtime config. The default is 2 when neither the runtime limit, `PI_SUBAGENT_MAX_DEPTH`, nor this setting supplies a limit. Per-agent `maxSubagentDepth` can tighten the limit for that agent's child runs, but cannot relax an inherited stricter limit. This applies even to children that explicitly declare `tools: subagent` or `allowNestedSubagents: true`; at the cap, execution fanout is blocked instead of silently hiding nested work.

## `PI_SUBAGENT_PI_BINARY`

```bash
export PI_SUBAGENT_PI_BINARY=/path/to/pi-or-wrapper
```

Overrides the `pi` command pi-subagents spawns for project panes and the profile model probe. On a recognized standalone host (Bun-compiled Pi or pi-rust) it also selects the detached background host executable. That executable must accept Pi's bootstrap arguments and supply its compatible embedded SDK and adjacent release resources; bare Bun is not a substitute. Empty or whitespace-only values are ignored. Failed launches are not retried with another runtime.

Foreground children remain sessions inside the parent. Npm background children retain their Node runner and host-package peer aliases; this variable does not turn npm Pi into a binary-backed runner. See [Standalone background execution](standalone-background.md) for the official tested target.

## `PI_PACKAGE_DIR`

```bash
export PI_PACKAGE_DIR=/path/to/pi-coding-agent-package
```

Pi's own package/assets root. Npm background children receive the detected npm host root as `PI_PACKAGE_DIR`, which overrides an inherited bundled layout; Bun-compiled hosts pass the parent's value through so children keep their release assets.

## `PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT`

```bash
export PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT=/path/to/pi-coding-agent-package
```

Overrides host-package discovery for spawned children. Foreground CLI resolution uses this root to locate the `pi` CLI script, and the detached background runner uses it for jiti host resolution and peer-package aliases, so both child kinds agree on one host. The value must be the root of a canonical `@earendil-works/pi-coding-agent` installation (the directory containing its `package.json`, with that package name); both child kinds still validate the package name and its peer packages from that install tree, so a package whose manifest carries a different name is rejected even with the override set. Empty or whitespace-only values are ignored.

The default in-process child session loader consults the same discovery. Before falling back to a bare `@earendil-works/pi-coding-agent` import, it resolves the host package root (a verified Pi-owned JavaScript entry, then this override, then any other Pi-owned entry such as an extensionless `.bin/pi` symlink, then the embedding host's dependency, then pi-subagents' own install tree as a last fallback) and imports the host's entry file directly, so children share the host's single SDK instance instead of a second copy. For an embedding host, discovery walks ancestor `node_modules` directories from the host entry's canonical location to find its Pi dependency before using the extension's install tree. Roots whose `package.json` name is not `@earendil-works/pi-coding-agent` are rejected. When this override is selected, an unimportable root is reported instead of falling back to a bare import from a different tree, and foreground CLI resolution fails instead of falling back to another install or `pi` on `PATH`.

## `intercomBridge`

```json
{
  "intercomBridge": {
    "mode": "always",
    "instructionFile": "./intercom-bridge.md",
    "resultDelivery": true
  }
}
```

Controls whether subagents receive runtime coordination instructions and whether `contact_supervisor` is auto-added to their tool allowlist when needed.

Fields:

- `mode`: default `always`; use `fork-only` to inject only for forked runs, or `off` to disable the bridge.
- `instructionFile`: optional Markdown template replacing the default bridge instructions. `{orchestratorTarget}` is interpolated with the parent session target. Relative paths resolve from `~/.pi/agent/extensions/subagent/`. The default template does not name the session, because `contact_supervisor` resolves it from the child runtime config; a template that does name it ties `launchContractDigest` to the parent session, and launch-contract preflight then needs `orchestratorTarget` to match.
- `resultDelivery`: default `false`; set `true` only when an external listener consumes `subagent:result-intercom` and acknowledges the grouped completion payload. This is optional external result delivery, not native supervisor messaging. Enabled delivery waits for acknowledgement and reports acknowledgement failures. It does not change supervisor asks or progress updates.

Bridge activation requires a targetable current parent session id, which `pi-subagents` passes to children automatically. Native supervisor messaging does not require an external `pi-intercom` installation or per-agent extension allowlists: children use `contact_supervisor`, and parents see waiting questions in `subagent_status` and answer with `subagent_reply({ replyTo, message })`. Agents can still use an external `intercom` tool when they explicitly request a provider that supplies it.

The default injected guidance tells children to use `contact_supervisor` with `reason: "need_decision"` when blocked or needing a decision, `reason: "progress_update"` only for meaningful blocked/progress updates, and avoid routine completion handoffs.

## `worktreeBaseDir`

```json
{ "worktreeBaseDir": "/Users/matt/code/.worktrees/pi-subagents" }
```

Sets the native dedicated root directory for `worktree: true` runs. Relative paths resolve from the repository root, `~/...` expands to your home directory, and `PI_SUBAGENTS_WORKTREE_DIR` is used when config is unset. When native allocation is used and both are unset, the dedicated root defaults to `{dirname(repoRoot)}/worktrees`, a `worktrees` directory alongside the repository checkout.

Each native worktree leaf is `{dedicatedRoot}/{projectName}/pi-worktree-{runId}-{index}`, where `{projectName}` is the repository directory name (`basename(repoRoot)`), `{runId}` identifies the run, and `{index}` counts the children within the run. `worktreeBaseDir` and `PI_SUBAGENTS_WORKTREE_DIR` override only the dedicated root; the `{projectName}/pi-worktree-{runId}-{index}` nesting under it always applies for native allocation. Unsafe locations are rejected instead of created: setup fails when the dedicated root sits inside the repository checkout or the Pi extensions directory, or when a worktree would land directly inside the repository parent.

## `worktreeProvider`

```json
{ "worktreeProvider": "auto", "worktreeBranchPrefix": "pi-subagents/" }
```

Selects the managed worktree allocator: `auto` (the default) uses Worktrunk when its machine-readable interface is available and otherwise falls back to Pi's native Git worktrees; `native` always uses Pi's Git implementation; and `worktrunk` fails closed when Worktrunk is unavailable or incompatible. On Windows, pi-subagents invokes Worktrunk through `git wt` to avoid Windows Terminal's conflicting `wt.exe` alias. A configured `worktreeBaseDir` (or `PI_SUBAGENTS_WORKTREE_DIR`) selects native allocation and cannot be combined with explicit `worktrunk`.

`worktreeBranchPrefix` is normalized as a Git ref namespace and defaults to `pi-subagents/`. Branch names include readable task/lane identity plus run and fan-out indexes. Pi continues to own setup hooks, launch, handoff/diff evidence, resume, and cleanup; Worktrunk is used only to allocate and report the worktree path.

Set `worktree` to `true` to make managed worktree isolation the default for launches that omit the per-call `worktree` flag. A per-call value still takes precedence.

## `worktreeSetupHook`

```json
{
  "worktreeSetupHook": "./scripts/setup-worktree.mjs",
  "worktreeSetupHookTimeoutMs": 45000
}
```

The hook runs once per created worktree. Paths must be absolute, `~/...`, or repo-relative; bare command names are rejected.

Before the hook runs, a new worktree gets a `node_modules` link to the main checkout's `node_modules` when one exists, so a worktree that installs nothing can still load its dependencies. A hook that installs dependencies must remove that link first, for example with `fs.rmSync(path.join(worktreePath, "node_modules"), { force: true })`. Otherwise the install writes through the link into the main checkout's `node_modules`.

Setup command waits are nonblocking and cancellable through existing run controls. Existing run deadlines and the hook timeout still apply; there is no new setup timeout or configuration.

Setup commands, including Git hooks, must be finite and await all descendants before reporting success; do not start background services. Exit zero, natural pipe closure, complete bounded output, and valid JSON/path metadata are trusted completion for launch and cleanup—not observed process-tree proof. Violations are unsupported: protection against deleting a worktree with an undisclosed live descendant is not guaranteed. No additional Windows containment guarantee is provided.

stdin is a JSON object with `repoRoot`, `worktreePath`, `agentCwd`, `branch`, `index`, `runId`, and `baseCommit`. stdout must be one JSON object, for example:

```json
{ "syntheticPaths": [".venv", ".env.local"] }
```

`syntheticPaths` must be relative to the worktree root. They are removed before diff capture so helper files do not pollute patches. Tracked files are never excluded; marking a tracked path as synthetic fails setup. Default timeout is `30000` ms.

## `missions`

```json
{
  "missions": {
    "enabled": true,
    "globalIndex": true,
    "retainTerminal": 200
  }
}
```

Automatic missions are enabled by default for ordinary launches with a task. Use per-launch `mission: false` for intentionally ephemeral work, or set `enabled: false` to disable automatic creation globally; explicit mission actions and `missionId`/`mission` launch fields still work.

- Mission records default to a project-keyed directory under pi's agent directory (`~/.pi/agent/missions/projects/<project-hash>/`). This keeps the project worktree clean.
- `directory` may be absolute, `~/...`, or project-relative. Set it to `.pi/subagents/missions` to opt in to project-scoped records.
- `retainTerminal` is a positive count (default `200`); pruning removes only the oldest completed, failed, or cancelled records and their pointers, never planned, active, waiting, needs-decision, or corrupt records.
- The user-global index contains pointers only; missing-record pointers self-heal when globally listed. Set `globalIndex: false` to disable writes or `globalIndexDir` to redirect it.

## `authorityPolicy`

```json
{
  "authorityPolicy": {
    "discardWorktree": "confirm",
    "destructiveCleanup": "confirm",
    "spawnBudgetGrant": "confirm",
    "scheduleCreate": "auto",
    "stopRun": "auto",
    "steerRun": "auto",
    "inspectorOpen": "auto",
    "projectOpen": "confirm"
  }
}
```

Each fixed action resolves to `"auto"`, `"confirm"`, or `"forbid"`. This is intentionally a small action map, not a generic policy language. Confirm-required control actions fail closed without an interactive UI.

`inspectorOpen` and `projectOpen` cover `subagent_inspector` with `op: "open"` and `subagent_project` with `op: "open"`, which launch an external inspector host or a Herdr project pane. Opening an inspector only reaches a plugin that reports itself available, so it defaults to `"auto"`; opening a project pane runs `herdr` (or `HERDR_BIN`) with no such check and opens a pane that hosts its own Pi session, so it defaults to `"confirm"`. Set `"projectOpen": "auto"` to restore the previous unprompted behavior. The policy applies to the tool calls; opening an inspector from the fleet TUI is already an explicit operator keypress and is unaffected.

## `artifactDir`

```json
{ "artifactDir": "session" }
```

Controls where subagent artifact files (inputs, outputs, transcripts, metadata) are stored:

- `"project"`: writes to `<cwd>/.pi/subagents/artifacts/`.
- `"session"` (default): stores artifacts under pi's session directory (`~/.pi/agent/sessions/<session>/subagent-artifacts/`), keeping the working directory clean. It falls back to the OS temp directory when no session file exists.
- `"temp"`: uses the OS temp directory.

This preference also controls the default workflow artifact directory used by scripted chaining. `"project"` uses `<cwd>/.pi/subagents/chain-runs/`; the directory keeps its legacy name for compatibility. The default `"session"` and `"temp"` use the user-scoped temp workflow artifact directory.

The `"session"` option uses the same directory that `cleanupAllArtifactDirs` already scans for age-based cleanup, so artifacts are still cleaned up automatically: files older than `artifactConfig.cleanupDays` (default 7, `0` turns cleanup off) are removed, including those in nested folders such as workflow `outputs/`. `handoffs/` and `worktree-diffs/` are kept, because they record worktrees that can be kept longer than that. Temporary workflow artifact directories are cleaned up separately after 24 hours. The same setting covers forked children: each one writes a copy of the parent's session file to the fork folder named under [`defaultSessionDir`](#defaultsessiondir), and once a day at extension load a copy is deleted when nothing has written to it for `cleanupDays` and its async run is not queued or running; the forked child's own artifacts, which live in that folder, go with it. Copies under a per-launch `sessionDir` are not deleted. Resuming a child after its copy is deleted fails with an error that says so.

When a project-scoped launch runs from an npm package directory, pi-subagents warns if package settings can include `.pi/subagents/` in the published package. Add `.pi/subagents/` to `.npmignore` (or `.gitignore` when no `.npmignore` exists), use a `files` allowlist that does not include `.pi/subagents/`, or select `"session"` or `"temp"`.

## `completionBatch`

```json
{
  "completionBatch": {
    "enabled": true,
    "debounceMs": 150,
    "maxWaitMs": 1000,
    "stragglerDebounceMs": 75,
    "stragglerMaxWaitMs": 400,
    "stragglerWindowMs": 2000
  }
}
```

Controls smart batching of async-completion notifications. When several background subagents finish within a short window, their successful completions are held briefly and delivered as a single quiet grouped completion instead of separate completions.

- A hard `maxWaitMs` cap (measured from the first completion in a group) guarantees nothing is held indefinitely.
- Late-finishing siblings that arrive within `stragglerWindowMs` of a group emit join a shorter straggler group governed by `stragglerDebounceMs` and `stragglerMaxWaitMs`.
- Failed and paused completions bypass batching and fire immediately, flushing any held successes first, so failure and needs-attention signals are never delayed.
- Set `enabled` to `false` to restore the original one-notification-per-completion behavior. Changes apply on the next session start.

## `completionNotify`

```json
{
  "completionNotify": {
    "mode": "failures"
  }
}
```

Chooses which finished background runs send a completion notice to the parent session. Each notice enters the parent's context, carries up to 2,000 characters of the child's output (a workflow's carries a preview of up to eight children), and starts a parent turn.

- `"all"` (default): every finished background run sends a notice.
- `"failures"`: only failed, paused and stopped runs send a notice, and they still wake the parent. A run that succeeds sends nothing.
- `"off"`: no finished background run sends a notice, failed ones included.

A run that sends no notice is still finished and its result is kept: it shows in `subagent_status`, FleetView and its run files, `subagent_wait` still returns when it ends, and `subagent:async-complete` is still emitted for other extensions. The parent model only learns of it when it checks. `/subagents-cost` finds a background run started over RPC `spawn` only through its notice, so it leaves out such runs that sent none. Detached foreground runs always send their notice, because it carries the result of the tool call the parent was waiting on. Control notices, such as needs-attention marks and the 30-minute check-in, are set by [`control`](#control). Changes apply on the next session start.

## `permissions`

Native child tool permission rules. See [watchdog.md](watchdog.md#native-child-tool-permissions).

## `PI_SUBAGENT_CACHE_RETENTION`

Sets the prompt-cache retention tier for child sessions, overriding `PI_CACHE_RETENTION` for children only. Environment-only; there is no config key. Accepts the same values Pi accepts, normally `short` or `long`.

Anthropic prices a cache write by the retention it is asked for: the 1h tier costs more per write than the 5m one. A parent that keeps a long-lived conversation earns that back by surviving idle gaps, but children are short-lived and rarely idle long enough to claim the longer window, so on a wide fanout the higher write price is paid without the benefit:

```text
PI_CACHE_RETENTION=long PI_SUBAGENT_CACHE_RETENTION=short
```

Unset by default, so children inherit the parent's retention and behaviour is unchanged unless you opt in. Both spawned children (through the launch environment) and in-process children (through the session's own stream function) honour it; the in-process path scopes the value per session rather than mutating `process.env`, so a child cannot change retention for a parent turn streaming at the same time.

Provider-reported `cacheWrite1h` usage confirms which tier a request used: it matches `cacheWrite` on the 1h tier and is `0` on the short one.

## `PI_SUBAGENT_STRICT_THINKING`

Set to `1` to refuse a native child whose requested thinking level its model does not support. Environment-only; there is no config key.

Pi runs a level the model does not support at the nearest one it does, so `provider/model:high` on a model without `high` silently runs at `medium`. With this set, that child fails before its first request, and the error lists the levels the model supports. A level the launch did not request, such as Pi's default, is still adjusted as before. The level is checked wherever the launch asked for it: the `:level` suffix, the `thinking` option or the agent's `thinking` field.

This is for setups where the requested level has to be honoured exactly or not at all, for example when a provider forwards it to another agent or service whose levels differ from Pi's.

Unset by default, so behaviour is unchanged unless you opt in. Background runners inherit it from the parent's environment. A child placed on a machine (`machine`) is checked against the level its remote Pi reports, and its error names the level that remote Pi applied instead of listing the supported ones.

## `PI_SUBAGENT_FS_RETRY_MAX_TOTAL_MS`

Caps the total time a single retried filesystem operation may sleep, in milliseconds. Environment-only; there is no config key.

Atomic status and result writes retry on `EACCES`, `EBUSY`, and `EPERM`, which on Windows are usually a scanner or a sibling process holding the destination of a rename for a moment. The retry ladder sleeps up to about 7.9s in total, and it sleeps *synchronously* — `Atomics.wait` parks the calling thread rather than spinning.

That is the right trade-off for a CLI. It is the wrong one for a long-lived process that loads `pi-subagents` in-process and runs those writers on its event loop: one contended rename stalls everything it serves for the length of the ladder, and because the thread is parked rather than busy, it presents as an unresponsive process sitting at 0% CPU. A wide fanout makes contention on a single `status.json` likely.

Set this to bound that stall. The ladder keeps its number of attempts and only the sleeps shrink, because `run-fanout-budget` and mission state locking use the ladder's length as their attempt budget:

```text
PI_SUBAGENT_FS_RETRY_MAX_TOTAL_MS=1000
```

Unset by default, so behaviour is unchanged unless you opt in. Opting in trades lock-wait tolerance for responsiveness: entries clamped to `0` return immediately, so contention that would previously have been waited out surfaces as an error sooner. Values that are not a non-negative integer fail instead of being coerced.
