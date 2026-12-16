# Tool reference

pi-subagents gives the model nine tools to start and manage child agents, and more tools for the rarely used features. Most users ask in plain language or use slash commands; this page is for looking up what a tool takes. Inside Pi, `/subagents-guide tool-reference` shows this page.

Rules that hold for every tool:

- Each tool declares every field it takes, with a fixed description, so every model sees the same fields and the declarations never change during a session. Pi refuses a field a tool doesn't declare.
- A reply is the result of the call, plus the facts listed under each tool. Replies carry no tips.
- The tools act on runs this Pi session started. They don't send messages to another Pi session that is already open; use a messaging tool for that.
- Codemode scripts can call every tool except `subagent_wait`. A launch from a script always runs in the background, and `async: false` is refused. Any call whose [`authorityPolicy`](configuration.md#authoritypolicy) decision is `"confirm"` is refused from scripts too, because it would wait for the user. So is `subagent_refine`, because it waits for a foreground reviewer child.
- When codemode is active at a session's first request, the session declares only `subagent` and `subagent_wait` of the nine; scripts call the others, and `subagent_wait`'s description ends with a sentence that says so. The rarely used tools and `tool_search` are unchanged. This is chosen at the session's first request, and a resumed or reloaded session keeps the choice its earlier requests show; [the subagent tools](configuration.md#the-subagent-tools) has the details.
- Which tools a child gets, and how `disabledFeatures` removes tools, is in [the subagent tools](configuration.md#the-subagent-tools).

## The nine tools

Every session declares these, plus `contact_supervisor`, except one that starts with codemode (see above). The descriptions are what the model reads.

| Tool | Description |
|------|-------------|
| [`subagent`](#subagent) | Start child agents: one with agent and task, several in parallel with tasks. A background run wakes you when it finishes. |
| [`subagent_agents`](#subagent_agents) | List the agents you can launch, or describe one. Schedules, missions, worktree cleanup, agent files, lanes, watchdog, panes, spawn budgets, child commands and dismissing runs have tools of their own: find them with tool_search if not listed. |
| [`subagent_status`](#subagent_status) | Show runs and child questions, or one run by id or prefix. |
| [`subagent_steer`](#subagent_steer) | Redirect a running run; a finished run takes subagent_resume. |
| [`subagent_resume`](#subagent_resume) | Continue a finished or paused run; use the new id it returns from then on. Without message it relaunches a stopped workflow. |
| [`subagent_stop`](#subagent_stop) | End runs; interrupt pauses them for resume. |
| [`subagent_wait`](#subagent_wait) | Block until runs finish; only when this turn needs the result. |
| [`subagent_reply`](#subagent_reply) | Answer a child's question; replyTo is the id from the notice or subagent_status. |
| [`subagent_workflow`](#subagent_workflow) | Run a JS workflow: await runs.run(key, {agent, task, label}); runs.all([...]) runs in parallel. Top-level await, explicit return, no nested async functions. With no script, file or name, runs this reply's ```` ```js workflow ```` block. |

`subagent_workflow` is not registered when `disabledFeatures` lists `workflow-scripts`.

### `subagent`

Starts children: one with `agent` and `task`, or several in parallel with `tasks`. Without `async`, the run goes to the background and its completion wakes the session. With `async: false`, the call waits and returns the result.

```ts
subagent({ agent: { name: "query-auditor", instructions: "Review SQL for missing indexes.", tools: ["read", "grep"] }, task: "Check queries in src/db and cite the slow paths.", async: true })
subagent({ agent: "scout", label: "Login mapper", task: "Trace login in src/auth. Return entry points with line numbers.", options: { tools: ["read", "grep"] } })
subagent({ agent: "worker", task: "Fix the retry bug in src/login.ts and run npm test", worktree: true, label: "Fix login retry" })
subagent({ tasks: [{ agent: "reviewer", task: "Review correctness" }, { agent: "reviewer", task: "Review the tests" }] })
subagent({ agent: "oracle", task: "Challenge this plan", context: "fork", async: false })
subagent({ agent: "worker", task: "Implement the fix", options: { acceptance: { level: "checked" }, toolTimeoutMs: 600000 } })
```

| Field | Type | Default | What it does |
|-------|------|---------|--------------|
| `agent` | string or object | - | A name (scout reads, worker edits, reviewer reviews; `subagent_agents` lists all) or a [one-off agent](#one-off-agents). Goes with `task`; excludes `tasks`. |
| `task` | string | agent default | The child starts cold: goal, paths, what to return. |
| `tasks` | array of `{ agent, task, cwd?, model?, label? }`, at least 1 | - | Children that run in parallel; their results come back in order. Use `label` inside each item to name that child. Excludes top-level `agent` and `task`. An item without `model` takes the top-level `model`, else falls back as `model` below. With `workflow-scripts` disabled, see [Chain and tasks without workflow scripts](configuration.md#chain-and-tasks-without-workflow-scripts). |
| `cwd` | string | session cwd | The child's working directory. With `options.machine`, the directory on that machine. |
| `model` | string | the agent's model, else this session's | The agent's model comes from its frontmatter, `subagents.agentOverrides` or `subagents.defaultModel`; an external CLI agent ignores `subagents.defaultModel` and, without its own model, uses its CLI's default. An exact `provider/id`; bare ids resolve only if unique, and agent names are not model ids. An unknown or ambiguous model fails with up to 5 closest registry ids to copy; `/subagents-models` lists them all. A suffix such as `provider/id:high` (`off/minimal/low/medium/high/xhigh/max`) overrides the agent's thinking level. On the `claude-code` and `claude-code-writer` adapters the model is Claude Code's own alias or id, and the same suffix becomes its `--effort`, bounded by `subagents.maxThinking` and by an enforced `subagents.modelScope`. |
| `context` | `fresh \| fork` | config or agent default, else `fresh` | `fork`: the child gets this chat. An explicit value wins. When omitted, [`defaultSubagentContext`](configuration.md#defaultsubagentcontext) wins over the agent's `defaultContext`, and an implicit fork falls back to fresh when the parent has no persisted session and leaf yet. An explicit fork never falls back. The packaged `worker` defaults to `fresh`; `oracle` and `advisor` default to `fork`. See [Fork context details](#fork-context-details). |
| `worktree` | boolean | `false` | Own git worktree from a clean checkout; one writer per folder. `options.baseRef` picks the commit it starts from. |
| `output` | string or `false` | agent default | Report file; `false`: none. See [Output mode details](#output-mode-details). |
| `label` | string, 1–80 characters | task excerpt | 2–4 words naming the child. Names its session and status row, and is sent as `description` in `subagent:async-started`. |
| `timeoutMs` | integer ≥ 1 | config `timeoutMs`, else 30 min in the foreground; in the background none in an interactive session, 30 min without a UI | Run deadline in milliseconds. Time a child spends waiting for a supervisor reply (`contact_supervisor`, an `intercom` ask) does not count. An interactive background run with no deadline gets a check-in every 30 minutes instead; see [`timeoutMs`](configuration.md#timeoutms). Running out of time ends the run. |
| `async` | boolean | background | Omit: runs in the background. `false`: waits for the result here (not from codemode scripts). A local foreground child runs inside the parent Pi process and never loads the parent's ambient extensions, but it does inherit the providers those extensions registered. Agents that need MCP tools (`mcpDirectTools`, or MCP tools from an adapter such as pi-mcp-adapter) must run in the background, where the runner process loads them. |
| `options` | object | - | Rare launch fields: the table below. An unknown key is refused. |

#### One-off agents

For one local Pi child, pass `agent: { name, instructions, tools }` instead of a profile name. Pi appends the role instructions to its prompt. Put the assignment in `task`, and use the usual `model` (including a thinking suffix), `context`, `async` and `options.skill`. The name belongs to that run, not the agent catalog. Concurrent runs can use the same name; address them by run ID. The call row marks the role as `(inline)`. Run artifacts still record the launch.

```ts
subagent({ agent: { name: "design-critic", instructions: "Challenge assumptions using only the supplied evidence.", tools: [] }, task: "Review this plan: …" })
subagent({ agent: { name: "schema-editor", instructions: "Preserve backward compatibility.", tools: ["read", "edit"] }, task: "Add an optional title to src/schema.ts.", worktree: true })
```

`subagent_resume` uses the saved role, selected skill names and tool restrictions, not a new profile with that name. Each revival applies the current delegation policy without widening the run's saved restrictions. Omit `options.skill` to keep the selected skills, pass new names to replace them, or pass `false` to disable them.

- Choose a new name (1–64 letters, digits, hyphens or underscores, starting with an ASCII letter). Existing agents and aliases are reserved. Instructions must be nonblank and at most 16,384 characters. For foreground runs, the entire saved resume contract (including the role and output schema) must fit in 64 KiB of serialized JSON.
- List the builtins the child can use: `read`, `grep`, `find`, `ls`, `bash`, `edit`, `write`. Use `[]` for none. The parent need not have these tools active. To restrict delegated tools, set a [capability ceiling](extension-api.md#capability-ceilings); disabling a tool in the parent alone does not restrict children. A tool list is not an OS sandbox.
- No runner, extension, permission, or nested delegation fields. Use separate calls, not `tasks` or workflows. Omit `options.tools`, `agentScope`, `machine`, `extensionBindings` and `requireLauncher`. Not available under an agent allowlist, in child-safe fanout or with `agent-management` disabled.

#### Launch options

These go in `subagent`'s `options`. A key turned off by [`disabledFeatures`](configuration.md#disabledfeatures) is refused with an error naming that setting.

| Key | Type | Default | What it does |
|-----|------|---------|--------------|
| `acceptance` | string/object/false | inferred | Evidence gates. See [Acceptance gates](#acceptance-gates). |
| `agentContract` | `{ version: 1 }` | - | Compatibility behavior for this run. With it, omitted, `"auto"` and `false` acceptance mean no acceptance request. |
| `agentScope` | `user \| project \| both` | `both` | Where agents are looked up. Project wins on collisions. |
| `artifacts` | boolean | `true` | Write debug artifacts. |
| `baseRef` | string | `HEAD` | Base for `worktree`: `HEAD` or a named ref such as `refs/heads/release`, `refs/tags/v1` or `origin/main`. Commit ids and expressions such as `HEAD~1` are refused. It resolves when the worktree is made, and the source checkout must still be clean. |
| `chain` | array | - | Only with `workflow-scripts` disabled: steps that run in order. See [configuration](configuration.md#chain-and-tasks-without-workflow-scripts). |
| `chatProgress` | `auto \| off \| live-card` | `auto` | In-chat live card for watched foreground workflows in the same Git repository. `live-card` requires `async: false` and the same repository. |
| `checkpointBeforeDeadlineMs` | number | config | Background single-agent runs only. This many milliseconds before the deadline, the child is asked to checkpoint and stop: finish the current tool call, report changed files, build/test state, remaining work and commit/PR state. Best effort; the deadline still applies. |
| `control` | object | config `control` | When a child is marked stuck (`needs_attention`) or long-running; marks never stop a run. Overrides config one field at a time. Fields and defaults: [`control`](configuration.md#control). |
| `extensionBindings` | object | - | Child-only plain JSON keyed by namespaces like `package.name/1`: at most 16 namespaces, depth 16, 256 properties, 16 KiB. Native Pi launches only. The child's extensions read it from `PI_SUBAGENT_EXTENSION_BINDINGS`. |
| `fast` | boolean | `false` | Request the faster OpenAI service tier (see [`fastServiceTier`](configuration.md#fastservicetier)); may cost more. |
| `gate` | string \| object | - | One host-run verification command, shorthand for verified acceptance. The object form `{ command, output?: "json", schema?, timeoutMs? }` is a [typed gate](#typed-gates). Excludes `acceptance` except `false`. |
| `globalConcurrencyLimit` | integer ≥ 1 | config | Only with `tasks`, while workflow scripts are on: how many of the children run at once. |
| `includeProgress` | boolean | `false` | Include full progress in the result. |
| `lane` | object | - | Lane metadata for the run; see [workflows](workflows.md). |
| `machine` | string | - | Run the child on a Herdr saved machine, a Rex host, a Herdr Core machine, or `"local"` (the terminal this Pi runs in); see [agents.md](agents.md#running-a-pi-child-on-this-machine-rex-herdr-or-herdr-core). |
| `maxOutput` | object | none | Final output limits `{ bytes?, lines? }`. Child output has no default cap; use `outputMode: "file-only"` for large output. |
| `mission` | object/false | auto-create | The enclosing mission: `{ title \| summary, objective?, goal?, budget?, labels? }` with exactly one non-empty `title` or `summary`. `false`: no mission. |
| `missionId` | string | - | Attach the run to an existing mission. |
| `outputMode` | `inline \| file-only` | `inline` | `file-only` returns a pointer to the saved `output` instead of its text. |
| `outputSchema` | object/false | agent default | JSON schema for a structured result; `false` turns off an agent's default. |
| `requireLauncher` | `{ name, definitionDigest }` | - | Refuse the launch unless it runs under that launcher; see [agents.md](agents.md). |
| `reuseFrom` | string | - | Only with `tasks`, while workflow scripts are on: the id of a `tasks` run stopped by a reload or a Pi exit; its finished children are reused. See `subagent_workflow`'s `options.reuseFrom`. |
| `sessionDir` | string | derived | Session log directory. |
| `share` | boolean | `false` | Upload the session to a GitHub Gist; see [Session sharing](#session-sharing). |
| `skill` | string/array/false | agent default | Skills for the child; `false` turns them off. |
| `tools` | nonempty string array | agent list | Narrow one local Pi child's explicit tool list for this run. Use `label` to name the role and `task` for its instructions; no profile is created or changed. Select only declared, non-excluded tool names, not paths or delegation tools. Session restrictions still apply. Omit a tool (including `contact_supervisor`) to withhold it. Internal structured output is separate. Not for launchers, placed children, batches or workflows. |
| `toolBudget` | object | none | Tool-call budget `{ soft?, hard, block? }`. At `soft` the child is told to finish; after `hard` the tools in `block` (default `read`, `grep`, `find`, `ls`; `"*"` for all) are refused. See [Budget guidance for writers](#budget-guidance-for-writers). |
| `toolTimeoutMs` | number | five minutes for known-fast tools | Hard deadline for one tool call. Call value, then agent, then config, then `PI_SUBAGENT_TOOL_TIMEOUT_MS`. `contact_supervisor`, `intercom` and the subagent tools are exempt. |
| `usageBudget` | object | none | Reported-usage budget `{ tokens?: { soft?, hard }, costUsd?: { soft?, hard } }`. Hard limits stop later child launches; running children are not stopped. |

#### Replies

A launch reply is the executor's result text, followed by these facts when they apply:

1. A foreground run that finished or paused: `Run <id> is <done|paused>. To continue it: subagent_resume({id:"<id>", message})`.
2. A fork launch: how much of this chat the child got.
3. A reviewer launched alone or in `tasks` with `context: "fork"` on the call: `⚠ <agent> reviews from a fork; reviewers usually work better with fresh context, since a fork inherits the conversation it should judge.` A reviewer is an agent with `acceptanceRole: read-only` that does not set `defaultContext: fork`, such as `reviewer` and `evidence-auditor`; `oracle`, which defaults to fork, is not one. The agent is the one the launch ran, found at the call's `cwd` and `agentScope`. A fork chosen by `defaultSubagentContext` and a reviewer step of `options.chain` get no line.
4. Other runs working in the same folder: `⚠ Also running from <cwd>: <label> <id>, …`.
5. A writer launched with a `toolBudget`: a warning that the budget can block it.
6. A launch from a fanout child: `Its result does not wake you: collect it with subagent_wait before you finish.`

An error reply is the executor's error text. When a background launch passed its checks but its run could not be created or its runner could not start, so nothing ran, it ends with `Retry the same call once; if it fails again, report this error and the run's state to the user, since doing the work another way needs their approval.` A refused call, such as an unknown agent, a bad field or a missing `cwd`, does not get this line: its error names the fix. Neither does a foreground launch (`async: false`) that fails, a `tasks` run or workflow included, since it may have finished work that a retry would repeat.

A codemode script gets `{ runIds: string[], background: boolean, text: string }` back from `tools.subagent(...)`, so it can read run ids without parsing text.

#### Old call shapes

`subagent` refuses calls in 0.90's shape before anything runs:

- With `action`: `subagent: action was replaced by tools of its own: subagent_agents, subagent_status, subagent_steer, subagent_resume, subagent_stop, subagent_wait (not from scripts), subagent_reply. Schedules, missions, worktrees, agent files and the rest have tools of their own, such as subagent_schedule. If they are not in your tool list, find them with tool_search, by what you want to do (for example "schedule").` The text is the same whether or not Pi has tool search.
- With `workflow` or `args`: `subagent: for several children at once pass tasks:[{agent, task}]; for a workflow script use subagent_workflow.` When workflow scripts are turned off, `subagent_workflow` is not there, so the text ends `…pass tasks:[{agent, task}], or steps in order as options.chain.` instead.
- Any other unknown field gets Pi's own validation error.

### `subagent_agents`

Lists the agents you can launch, or describes one. Agent definitions are not loaded into context until the model asks.

```ts
subagent_agents({})
subagent_agents({ search: "review" })
subagent_agents({ agent: "scout" })
```

| Field | Type | What it does |
|-------|------|--------------|
| `agent` | string | Describe this agent. Without it, list agents. |
| `search` | string | List only agents whose name, alias or description contains this text (case-insensitive). |
| `agentScope` | `user \| project \| both` | Only user agents or only project agents. Default `both`. |
| `cwd` | string | The project whose agents to read. Default: this session's folder. |

A list shows at most 30 agents, then a `+N more` line that points at `search`. For agents that run on Pi, a description includes the acceptance level a single launch enforces. An agent the capability ceiling does not allow stays visible in a separate section instead of being hidden.

The description ends with a sentence that names the [rarely used tools](#rarely-used-tools) and says to find them with `tool_search` when they are not in the tool list; without it, models in tests used `git worktree` or wrote agent files by hand instead of searching.

### `subagent_status`

Shows runs and child questions, or one run.

```ts
subagent_status({})
subagent_status({ view: "fleet" })
subagent_status({ id: "1a2b3c4d" })
subagent_status({ id: "1a2b3c4d", view: "transcript", index: 0, lines: 80 })
subagent_status({ view: "children" })
subagent_status({ id: "1a2b3c4d", view: "debug" })
```

| Field | Type | What it does |
|-------|------|--------------|
| `id` | string | One run, by id or prefix. Exact foreground, top-level background and nested run ids are matched before prefixes. Without `id`, lists runs and waiting child questions. |
| `view` | `fleet \| transcript \| children \| debug` | `fleet`: the active-run overview. `transcript`: the tail of the run's live output log or saved transcript. `children`: up to the last 10 retained workflow children, with run ids and whether each is resumable (see [Retained children](#retained-children)). `debug`: debug details of one run; needs `id`. |
| `index` | integer ≥ 0 | One child of a multi-child run. |
| `lines` | integer 1–500 | Transcript lines, default 80. |

- The status of one run shows its children, the context each child used next to the tokens it spent, session and artifact paths when known, and for a nested run its root and parent.
- Inside a fanout child, `subagent_status` without `id` needs an id when no local foreground run is active, so children cannot list unrelated top-level runs.
- `fleet` is read only; steer and stop with their own tools.

### `subagent_steer`

Redirects a running run. A finished run takes [`subagent_resume`](#subagent_resume).

```ts
subagent_steer({ id: "1a2b3c4d", message: "Skip the tests folder; focus on src/auth" })
subagent_steer({ id: "1a2b3c4d", message: "Check this after the current turn", mode: "follow_up" })
subagent_steer({ id: "1a2b3c4d", message: "Guidance for child 2", index: 1, mode: "auto" })
```

| Field | Type | What it does |
|-------|------|--------------|
| `id` | string, required | The run. |
| `message` | string, required | The guidance. |
| `index` | integer ≥ 0 | One child of a multi-child run. |
| `mode` | `steer \| follow_up \| auto` | `steer` (default) interrupts the current turn. `follow_up` waits for the next turn boundary. `auto` uses the same delivery as `steer`, without the automatic pause-and-revive recovery after a missed acknowledgment. |

The call waits up to three seconds for a receipt and returns a request id with `delivered`, `scheduled`, `pending`, `partial`, `recovered` or `failed`, plus per-child states and `deliveryStatus: "delivered" | "queued"`. For background runs, delivered means the child consumed the input; for foreground runs, that Pi accepted it. Neither means the model complied. A pending indexed child returns `scheduled`.

Only a top-level single run may interrupt after the acknowledgment deadline and recover after a further 15-second pause and revival; multi-child and nested runs never interrupt on their own. Recovery starts a replacement only after the run is confirmed paused, a saved session exists, and deadline, turn and tool budgets remain; otherwise the run stays paused with an error. The queue of messages kept for a revival holds 20 and returns an error when full. A `follow_up` sent to a finished retained workflow child becomes the first message of its next resume; it does not revive the child by itself. The run's `steering` record keeps the last 20 requests.

`/subagents-steer <run-id> [--child <child-id>] <message>` does the same for non-TUI sessions and RPC hosts. `--child` takes the child id shown in status (workflow key, child run id, or `step:<index>`). The slash command and RPC never use pause-and-revive recovery, so the caller keeps authority over the exact child it addressed.

### `subagent_resume`

Continues a finished or paused run as a new child that starts from the old run's session. Use the new id it returns from then on. Without `message`, it relaunches a stopped workflow.

```ts
subagent_resume({ id: "1a2b3c4d", message: "Now add a test for the empty case" })
subagent_resume({ id: "1a2b3c4d", message: "Follow-up for child 2", index: 1 })
subagent_resume({ id: "1a2b3c4d", message: "Finish the docs", options: { timeoutMs: 1800000 } })
subagent_resume({ id: "<stopped-workflow-id>" })
```

| Field | Type | What it does |
|-------|------|--------------|
| `id` | string, required | The run to continue. |
| `message` | string | The follow-up. Without it, see stopped workflows below. |
| `index` | integer ≥ 0 | One child of a multi-child run. |
| `options` | object | For the new run: `model`, `timeoutMs`, `output`, `async`, `worktree`, `baseRef`, `acceptance`, `toolBudget`, `usageBudget`, `machine`, `context`, `skill`, `agentScope`, `artifacts`, `maxOutput`, `share`, `agentContract`, `fast`, `control`, `outputSchema`, `outputMode`, `lane`. Each works as the [launch option](#launch-options) or `subagent` field of the same name. |

- Paused, completed and failed children can be resumed; stopped runs cannot. It does not interrupt a live run: use `subagent_steer`.
- The run's child must have a saved session file. Nested runs can be resumed by nested id when their route or saved session is known.
- A resume keeps its agent, model and tool contract unless `options` changes them, and keeps the agent's `timeoutMs`.
- A completed external-job run continues its provider conversation when the provider supports follow-ups; a running one is refused until it finishes.
- A Pi child placed in a pane on this machine (`machine: "local"`) resumes in the background with its transcript. A pane it left open is closed first, so two Pis never write one session file. A child placed on another machine cannot be resumed.
- Only one resume of a session runs at a time; a second attempt fails and names the run that holds it.
- Without `message`, a background workflow that stopped because its session was replaced or its Pi process exited relaunches once from the launch it saved, reusing its finished children: `Resumed workflow '<id>' as <new id>.` A run that cannot be resumed is refused with `Cannot resume workflow '<id>': <reason>.` The owning session also does this on its own when reopened, unless [`autoResume`](configuration.md#autoresume) is off.
- Without its own `output`, a resume saves the new report next to the original as `<name>.<first 8 characters of the new run id><ext>`, so the earlier report is kept.

### `subagent_stop`

Ends runs. With `interrupt: true` it pauses them instead, so they can be resumed.

```ts
subagent_stop({ ids: ["1a2b3c4d"] })
subagent_stop({ ids: ["1a2b3c4d", "9e8f7a6b"] })
subagent_stop({ ids: ["1a2b3c4d"], interrupt: true })
subagent_stop({ ids: ["1a2b3c4d"], childId: "review" })
subagent_stop({ ids: ["1a2b3c4d"], drain: true })
```

| Field | Type | What it does |
|-------|------|--------------|
| `ids` | string[], at least 1, required | The runs. Each id gets its own reply line, one failing id doesn't stop the others, and the call fails only when every id failed. When `authorityPolicy` asks for confirmation, the user is asked once for the whole list. |
| `interrupt` | boolean | Pause the current turn instead of ending the run; the run can be resumed. Works on nested ids too. |
| `drain` | boolean | One id only. A live background workflow starts no new children or `runs.host` commands; children already running finish and keep their results. The workflow then ends as stopped and is never resumed. A full stop still works during a drain. |
| `childId` | string | One id only. Stop one pending or running child of a multi-child run or workflow while the rest continue. Child ids come from status. |

- A stopped run is not a pause: start a new run instead.
- Stop works on this session's top-level background runs; foreground and nested runs are refused (interrupt them instead).
- `/subagents-stop` without an id opens a selector with confirmation in the TUI; with two or more runs, its first row stops them all. `/subagents-stop <run-id> <child-id>` stops one child. Inactive schedules appear there labeled as schedules and are paused, not stopped.

### `subagent_wait`

Blocks until runs finish. A finished background run wakes the session anyway, so wait only when this turn needs the result. Scripts cannot call it.

While a codemode session leaves the other subagent tools out of its requests, the description ends with: `Scripts call subagent_status({id}), subagent_stop({ids}), subagent_workflow (workflow scripts) and the other subagent_* tools; describeTool(name) shows a tool's fields, searchTools finds one by task ("schedule").` With workflow scripts disabled, `subagent_workflow (workflow scripts)` is left out.

```ts
subagent_wait({ id: "1a2b3c4d" })
subagent_wait({ all: true })
subagent_wait({ id: "1a2b3c4d", nonBlocking: true })
```

| Field | Type | What it does |
|-------|------|--------------|
| `id` | string | Wait for this run. |
| `all` | boolean | Wait for all work active when the call starts. |
| `nonBlocking` | boolean | With `id`: return a subscription token at once and wake the session later. Needs a host with a UI. Not with `all`. |
| `stopOnAttention` | boolean | A blocking wait returns when a run needs attention. `false` keeps waiting through that, except for a child's question. |
| `timeoutMs` | integer ≥ 1 | How long to wait, default 30 minutes. When it elapses, the call returns a non-error `window_elapsed` result and the work keeps running. |

A wait also ends for a supervisor request, user input or abort. Other extensions can make their own background jobs visible to `subagent_wait`; see [extension-api.md](extension-api.md).

### `subagent_reply`

Answers a child's question. Children ask with `contact_supervisor`; the question arrives as a notice and shows in `subagent_status`.

```ts
subagent_reply({ replyTo: "<question id>", message: "Yes, rerun only that job." })
```

| Field | Type | What it does |
|-------|------|--------------|
| `replyTo` | string, required | The question's id, from the notice or `subagent_status`. |
| `message` | string, required | The answer. |
| `to` | string | The run id or agent of the child that asked. |

### `subagent_workflow`

Runs a JavaScript workflow script. The script calls `runs.run(key, { agent, task, label })` for one child and `runs.all([...])` for children in parallel. See [Workflow scripts](#workflow-scripts) and [workflows.md](workflows.md).

```ts
subagent_workflow({})                                   // runs this reply's ```js workflow block
subagent_workflow({ async: true })
subagent_workflow({ file: "./workflows/review.js", args: { target: "src/auth" }, cwd: "/path/to/project" })
subagent_workflow({ script: "return runs.run(\"main\", { agent: \"scout\", task: \"Map src\" });" })
subagent_workflow({ name: "review", args: { task: "Review the auth flow" } })
subagent_workflow({ name: "run-ci", args: { command: "npm test" } })
subagent_workflow({ file: "./workflows/review.js", validate: true })
```

| Field | Type | What it does |
|-------|------|--------------|
| `script` | string | The script source. |
| `file` | string | A script file. Relative paths resolve against `cwd`; a value without `/` gets `./` in front. |
| `name` | string | A named workflow: `review` or `run-ci`, which pi-subagents ships, or one that another extension registered (see [Trusted workflow resources](extension-api.md#trusted-workflow-resources)). Several children at once without a script is `subagent`'s `tasks`. |
| `args` | object | Plain-JSON input the script reads. |
| `cwd` | string | The workflow's working directory. |
| `worktree` | boolean | Give each child its own git worktree; a child's own `worktree: false` overrides it. |
| `async` | boolean | Workflows run in the background by default; `false` waits for the result. |
| `validate` | boolean | Check the script without launching anything. Returns `{ ok, errors }` and fails the call when `ok` is false. |
| `options` | object | `reuseFrom`, `globalConcurrencyLimit`, `maxSubagentSpawnsPerRun`, `preflight`; `timeoutMs`, a deadline for the whole workflow; `output`, a file for the workflow's result; `label`; and `model`, `context` or any [launch option](#launch-options) as a default for every child. |

- Use at most one of `script`, `file` and `name`. With none of them, the call runs the reply's ```` ```js workflow ```` block, and two such calls in one reply are refused.
- From a codemode script there is no reply block, so a call without a source is refused: `subagent_workflow reads a ```js block from the reply, which a codemode script has none of. Pass the script source as script, or a path as file.` From a script, `tools.subagent_workflow(...)` returns `{ runIds, background, text }`.
- `options.reuseFrom` is the exact id of a background workflow stopped by a reload or a Pi exit. A background relaunch of the same script in the same `cwd`, from any session, reuses that run's finished children and waits for its running ones; see [workflows.md](workflows.md).
- `options.preflight` holds advisory lane hints for raw scripts only; see [bounded workflows](workflows.md#opt-in-bounded-workflows).
- `options.globalConcurrencyLimit` and `options.maxSubagentSpawnsPerRun` bound how many children run at once and in total; see [configuration](configuration.md#maxsubagentspawnsperrun).
- A background workflow whose run could not be created ends its error reply with the same retry line as a [`subagent` launch that could not start](#replies). A foreground workflow that fails, a script error and a refused script do not.

## Rarely used tools

These tools are not declared up front. When a parent session starts, pi-subagents turns on Pi's `tool_search` if Pi registered it and at least one of these tools is registered; `tool_search` adds about 267 tokens per request. The model searches by what it wants to do, for example "schedule", and Pi loads the matching tools. One search loads up to eight of these tools at once: about 2,800 tokens once per session on Claude (about 1,100 on GPT), read from the prompt cache afterwards.

Pi registers its built-in tool search by default. With `--no-extensions`, or a `-builtin:tool-search` entry in Pi's settings, it is not there to load these tools, so pi-subagents declares all of them when the session starts instead. They then work like the nine tools, and cost about 4,100 more tokens per request on Claude, read from the prompt cache after the first. To keep them off the request until they are needed, load the built-in with `-e builtin:tool-search` or remove that settings entry.

They belong to the namespace `subagents`. Only the parent session gets them, and a tool is registered only while its feature is on. Each tool picks its action with `op`; the other fields are flat. `cwd`, where a tool takes it, is the project folder the action works in, and relative paths resolve against it; it defaults to the session's folder.

| Tool | `op` values | Not registered when |
|------|-------------|---------------------|
| [`subagent_schedule`](#subagent_schedule) | `create`, `list`, `show`, `history`, `pause`, `resume`, `run`, `run-due`, `delete` | `scheduledRuns.enabled: false` |
| [`subagent_mission`](#subagent_mission) | `create`, `list`, `show`, `update`, `resolve-decision`, `attach-run`, `close` | `disabledFeatures` lists `missions` |
| [`subagent_lane`](#subagent_lane) | `status`, `recordMerge`, `recordSupersession` | `lane-management` |
| [`subagent_worktree`](#subagent_worktree) | `cleanup`, `discard` | `lane-management` |
| [`subagent_agent_edit`](#subagent_agent_edit) | `create`, `update`, `delete`, `eject`, `disable`, `enable`, `reset` | `agent-management` |
| [`subagent_refine`](#subagent_refine) | `refine`, `show`, `rollback` | `agent-management` |
| [`subagent_watchdog`](#subagent_watchdog) | `status`, `check`, `configure`, `recommend-model` | `watchdog` |
| [`subagent_inspector`](#subagent_inspector) | `open`, `command`, `status`, `close` | `panes` |
| [`subagent_project`](#subagent_project) | `open`, `status`, `close` | `panes` |
| [`subagent_spawn_budget`](#subagent_spawn_budget) | one action: grant more spawns | `spawn-budget-grants` |
| [`subagent_child_command`](#subagent_child_command) | `status`, `yield`, `cancel` | always registered |
| [`subagent_dismiss`](#subagent_dismiss) | one action: dismiss | always registered |

### `subagent_schedule`

Runs a workflow later or on a timetable. Fields: `id`, `name`, `script`, `file`, `args`, `cwd`, `at`, `every`, `on`, `timezone`, `catchUp`, `overlap`, `sessionOnly`, `quiet`, `missionId`, `baseRef`, `timeoutMs`.

```ts
subagent_schedule({ op: "create", name: "pr-review", file: "./review.js", every: "week", on: ["mon", "tue", "wed", "thu", "fri"], at: "09:00", timezone: "Europe/Berlin" })
subagent_schedule({ op: "list" })
subagent_schedule({ op: "pause", id: "<schedule-id>" })
```

`create` takes a script as `script` or `file`; with neither, it reads the reply's ```` ```js workflow ```` block. A single child is `runs.run("main", { agent, task })`. It needs exactly one trigger: `at` alone runs once, after a delay like `+10m` or at an ISO time with a timezone; `every` alone repeats at a fixed interval such as `30m`, `6h`, `2d` or `2w`; `every: "day"` or `"week"` repeats at `at: "HH:mm"` in `timezone` (an IANA name or `UTC`), and both must be given. Weekly `on` is a list of `mon` to `sun`; daily schedules leave it out, and `on` or `timezone` without `every: "day"` or `"week"` is refused. Missing local times are skipped; repeated times fire once. `catchUp` is `latest` (default) or `none`; `overlap: "skip"` skips a fire while the previous one runs. `sessionOnly: true` ties the schedule to the session that made it. `quiet: true` keeps successful automatic fires from waking the parent; failed, stopped or paused runs still wake it. `missionId` attaches each fire to an existing mission. `baseRef` is the Git ref that worktree children of each fire start from, as in `subagent`'s `options.baseRef`. `timeoutMs` is a deadline for each fire. The other ops take `id`. See [missions and schedules](missions.md#schedules).

### `subagent_mission`

Durable mission records that group runs. Fields: `missionId`, `mission`, `missionUpdate`, `missionStatus`, `missionScope`, `id`, `runId`, `runMode`, `runStatus`, `agent`, `summary`, `cwd`.

```ts
subagent_mission({ op: "create", mission: { title: "Auth refresh" } })
subagent_mission({ op: "show", missionId: "<mission-id>" })
subagent_mission({ op: "close", missionId: "<mission-id>", summary: "Shipped in #123" })
```

`create` takes `mission` (`{ title or summary, objective?, labels? }`); `show`, `update` (`missionUpdate`), `resolve-decision` (`id`, the decision's id, and `summary`, the answer), `attach-run` (`runId`, or the run id as `id`) and `close` (`summary`, optional) take `missionId`. `missionScope` is `project` (default) or `global`. See [missions.md](missions.md).

### `subagent_lane`

Records merge or replacement evidence for a lane in a parallel handoff manifest. Fields: `handoffPath`, `laneId`, `merge`, `supersession`, `cwd`. Every op takes `laneId` and `handoffPath`. See [Lane merge evidence and cleanup eligibility](#lane-merge-evidence-and-cleanup-eligibility).

### `subagent_worktree`

Cleans up or discards managed worktrees. Fields: `repo`, `mode` (`plan` or `apply`), `planId`, `handoffPath`, `cwd`. `cleanup` with `mode: "plan"` saves a plan; `mode: "apply"` with `repo` and the reviewed `planId` removes what the plan allows. `discard` takes `handoffPath` and is the separate, explicitly authorized destructive discard. See [Reviewed worktree cleanup](#reviewed-worktree-cleanup).

### `subagent_agent_edit`

Creates and changes agent files. Fields: `agent`, `config`, `agentScope`, `cwd`.

```ts
subagent_agent_edit({ op: "create", config: { name: "auditor", description: "Audits dependencies", systemPrompt: "You audit…", tools: "read, grep, bash", scope: "project" } })
subagent_agent_edit({ op: "update", agent: "auditor", config: { model: "openai/gpt-5" } })
subagent_agent_edit({ op: "disable", agent: "reviewer" })
```

- `create` needs `config.name` and `config.description`. It reads `config.scope` (`user`, the default, or `project`), not `agentScope`. `config.name` is the local name; `config.package` registers the runtime name as `{package}.{name}`.
- `config.tools`, `config.skills` and `config.reads` take one comma-separated string, such as `"read, grep, bash"`, not a list; `false` clears them.
- `config.aliases` takes a comma-separated string, a list, or `false` to clear them.
- `update` and `delete` take the runtime name, and `agentScope` only when that name exists in several scopes. Set an optional string field to `false` or `""` to clear it.
- `eject`, `disable`, `enable` and `reset` are for builtin agents; see [agents.md](agents.md#overriding-builtins).

### `subagent_refine`

Manages project-local refinement overlays for one agent. Fields: `agent`, `cwd`. `refine` starts one, `show` shows it, `rollback` undoes it. Refused from codemode scripts, because it waits for a foreground reviewer child to finish. `/subagents-refine <agent>` does the same. See [agents.md](agents.md#refinement-overlays).

### `subagent_watchdog`

Checks and configures the watchdog reviewer. Fields: `model` (`"recommended"` or `provider/id`), `thinking` (`off` to `max`, `inherit`, or `false`), `scope` (`session`, the default, `user` or `project`; only an explicit scope persists), `target` (`main`, `children` or `child`), `agent` (with `target: "child"`, the agent to set it for). `configure` needs `model`, `thinking` or both; the `session` scope sets only `target: "main"`. See [watchdog.md](watchdog.md).

### `subagent_inspector`

Opens an inspector pane for a background run. Fields: `id`, `index`, `focus`, `cwd`. `command` returns a standalone command without contacting a host; `open` picks an available inspector plugin; `status` and `close` use the plugin that owns the pane. Closing an inspector never stops the run. See [extension-api.md](extension-api.md).

### `subagent_project`

Opens a Herdr project pane: a peer Pi session in another project. Fields: `cwd`, `message`, `focus`. See [Herdr project panes](#herdr-project-panes).

### `subagent_spawn_budget`

Raises this session's spawn budget. Field: `additional`. Only the root interactive parent can call it, the user confirms it, and total grants cannot pass the configured cap. See [`maxSubagentSpawnsPerSession`](configuration.md#maxsubagentspawnspersession).

### `subagent_child_command`

Controls a long command in a child's `bash`. Fields: `id`, `index`, `toolCallId`. See [Command controls](#command-controls).

### `subagent_dismiss`

Field: `ids`. Closes the pane a finished pane-placed child left open (the run stays resumable), or clears a recovered workflow.

## Workflow scripts

Steps that run in order, in parallel, or both are a workflow script run by [`subagent_workflow`](#subagent_workflow). Write the script as one ```` ```js workflow ```` fenced block in the reply and call `subagent_workflow({})` in the same reply, or pass the source as `script` or a path as `file`.

Use `await runs.run(...)` for sequential steps and `await runs.all([{ key, agent, task }, ...])` for ordinary parallel fanout. `runs.all` resolves to an ordered array, not a key map, so use indexes, destructuring, or `.map(...)`, not `results.<key>`. Do not read `.output` from an unawaited `runs.run` launch. Stored `runs.run` promises are only for the advanced rolling fanout pattern under [Workflow steering](#workflow-steering), where every promise is later observed with direct `await`, `Promise.race`, or `Promise.all`. Several children at once without a script is `subagent`'s `tasks`; with `disabledFeatures: ["workflow-scripts"]`, `subagent` also takes `options.chain` (see [configuration](configuration.md#chain-and-tasks-without-workflow-scripts)). Helper functions must be plain functions or explicit Promise chains. Nested `async function` helpers, async arrows, and async methods are rejected so child-launch tracking stays portable across Node and Bun. For permission-sensitive host calls, use a named workflow such as `subagent_workflow({ name: "run-ci", args: { command: "npm test" } })`; raw scripts (a reply block, `script` or `file`) have unknown resource provenance and cannot call `runs.host`. A resolved resource may internally use `runs.host(key, { kind: "command", command, timeoutMs, output?, role?, provider? })` within its authority ceiling; there is no per-step `cwd`, and commands and relative output paths use the workflow `cwd`. Set `cwd` on the `subagent_workflow` call instead, or put a trusted directory change in the command (for example, `cd /path/to/worktree && npm test`).

`validate: true` checks statically decidable syntax and structure without launching children. It returns `{ ok, errors }` and fails the tool call when `ok` is false. Literal child `baseRef` values are checked against the runtime ref policy. Dynamic keys and values remain subject to runtime checks; static validation does not guess them.

`file: "./path/to/script.js"` loads the same JavaScript statement body from a file. Relative paths resolve against the request `cwd`, and absolute paths pass through. The host reads the file before validation, scheduling, or sandbox execution. The workflow sandbox still has no filesystem access. Missing, unreadable, and empty files fail as file input errors.

Raw scripts accept bounded plain-JSON `args`, including with `validate` and in `subagent_schedule`. Omitted raw args become `{}`; supplied args are deeply frozen in the sandbox. Normalized args persist in run and schedule evidence for diagnosis and exact replay, so never include secrets. Args are data only and do not grant `runs.host` authority.

For permission-extension interoperability, use one of the package-owned named workflows with bounded `args` instead of caller-supplied workflow text:

```ts
subagent_workflow({ name: "review", args: { task: "Review the auth flow" } })
subagent_workflow({ name: "run-ci", args: { command: "npm test" } })
```

The host resolves the script and authority internally and records bounded provenance in workflow details and receipts. User and project registries of named workflows are not supported yet.

```ts
subagent_workflow({ file: "./workflows/review.js", args: { target: "src/workflows" }, cwd: "/path/to/project" })
subagent_workflow({ file: "./workflows/review.js", args: { target: "src/workflows" }, validate: true })
subagent_schedule({ op: "create", file: "./workflows/review.js", args: { target: "src/workflows" }, every: "6h" })
```

Each script below is the ```` ```js workflow ```` block of a reply that then calls `subagent_workflow({})`:

```js workflow
// One child; return the child promise explicitly
return runs.run("main", { agent: "scout", task: "Analyze the auth flow" });
```

```js workflow
// Sequential workflow
const scan = await runs.run("scan", { agent: "scout", task: "Analyze auth" });
return (await runs.run("implement", { agent: "worker", task: "Implement from: " + scan.output })).output;
```

```js workflow
// Parallel workflow
const results = await runs.all([
  { key: "backend", agent: "reviewer", task: "Review backend" },
  { key: "frontend", agent: "reviewer", task: "Review frontend" }
]);
return results.map(result => result.output);
```

### Parallel sequential lanes

Use `runs.lanes(lanes)` inside a workflow script when several independent lanes each have ordered stages. This helper composes the existing workflow child runner; it does not add a top-level `lanes` parameter or a second persistence/cleanup system.

See the [staged-lane example](workflows.md#parallel-sequential-lanes) (guide topic `workflows`).

The first stage of each lane is launched by one existing `runs.all(...)` batch. Later stages run in lane order. Set `resume: "previous"` on a later stage to continue the preceding retained child; the helper requires that child’s returned `runId` and delegates to the existing resume checks. Stage keys are local to the lane, and generated child keys are `<lane>.<stage>`.

The complete plain-JSON inventory is validated before the first launch (maximum 32 lanes, 16 stages per lane, 64 total stages, and 64 KiB canonical JSON). A failed, stopped, or detached stage blocks only its lane and marks later stages `skipped`; an explicit `structuredOutput.verdict === "blocked"` has the same effect. Reviewer prose is not parsed. The bounded board returns lane/stage keys, state, `ok`, run ids, explicit output references, bounded errors, and optional verdicts, not transcripts. Use raw `runs.run(...)`/`runs.all(...)` for conditional or rolling workflows.

## Launch details

More about some of `subagent`'s fields and options, and about results that workflow scripts and later runs read.

### Budget guidance for writers

As a conservative orchestration policy, do not set a hard `toolBudget` or tight `usageBudget` on implementation workers, fix workers, reviewers with edit authority, or other mutation-capable children. A default tool budget blocks read/search tools rather than mutation tools, and reported usage has no reservation model, so neither tool-call counts nor token/cost totals measure whether a delivery slice is buildable or safe to hand off. Hard caps remain appropriate for explicitly read-only scouts, reviewers, and validators.

Bound writer work with a narrow task and an outer `timeoutMs` or `maxRuntimeMs` that leaves enough margin for the slice. An elapsed timeout is not a mutation-safe boundary and may still signal a child during tool work. Request a checkpoint after the current tool returns that records changed files, build/test state, and commit or PR state; for async single-agent runs, set `checkpointBeforeDeadlineMs`, otherwise steer by hand.

### Fork context details

Explicit `context: "fork"` fails fast when the parent session is not persisted, the current leaf is missing, or the branched child session cannot be created. By contrast, global `defaultSubagentContext: "fork"` and agent-level `defaultContext: fork` are preferences: when the parent has no persisted session file or current leaf yet, the launch uses `fresh` immediately instead of failing and requiring a retry. Global `defaultSubagentContext: "fresh"` starts fresh. Explicit `context: "fresh"` always wins over both preferences.

A forked child keeps the inherited transcript as the parent sent it, signed Anthropic `thinking` blocks included: a signature covers its block's content, so a verbatim copy stays valid, and Pi replays a signed block only to the model that signed it. Raw `redacted_thinking` blocks, signed thinking in a `context_edit` replacement, and every signed or redacted Anthropic thinking block of a [pruned fork](configuration.md#forkcontext) are still removed. A fork also ends at the last fully answered message: the parent's last conversation entry is normally the assistant message holding the in-flight `subagent` tool call, whose tool result does not exist yet, so that trailing message and any partial results or bookkeeping entries after it are dropped instead of sending an unanswered tool call. The child keeps its requested thinking level either way. Explicit `context: "fork"` never silently downgrades to `fresh`.

Apart from that dropped tail, a forked child's requests start exactly as its parent's last request did, so the provider reads the inherited conversation from the parent's prompt cache:

- The child sends its parent's system prompt and tool declarations unchanged. Its own instructions (its agent prompt, the subagent boundary, structured-output rules, and the list of tools it can call) go in a `<subagent_instructions>` block at the start of its task message. Sections that describe a loadout (tools, rules, docs, skills, MCP servers, project context) are not repeated there.
- A fork's prompt therefore includes the parent's base prompt, project and global context, skills, and its list of running runs when that is shown. This holds even when the fork's agent sets `inheritProjectContext`, `inheritGlobalContext`, or `inheritSkills` to `false`, and `systemPromptMode: replace` does not remove the parent's base prompt: the agent prompt goes in the instructions block in both modes.
- A parent tool the child does not have stays declared, and calling it returns Pi's "not found" error without running anything. A tool only the child has is declared at the fork point. Models whose Pi `compat` sets `supportsMidConvoSystemMessages` and `supportsMidConvoToolChanges` take it there and keep the cache; others get it appended to the tool list, which changes the very start of the request and loses the cache. Give a fork agent no tool the parent lacks to keep its cache on those models.
- A tool the child defines differently under a parent tool's name, such as a `structured_output` with its own schema, is declared again at the fork point with the child's definition, so the model sees the schema the child's tool checks. Pi cannot redefine a tool in place, so that request sends the child's tool list and loses the cache.
- On Anthropic-style endpoints where Pi sends a session-affinity header, a child that runs on the model that wrote its inherited history sends its parent's session id, so a router with several upstreams sends it to the one that holds the parent's cache. A child on another model sends its own session id.
- A child on a different model than its parent gets each inherited thinking block as plain text, so the parent's reasoning is sent to that model's provider. Pi-shaped redacted thinking (`redacted: true` on a `thinking` block) is kept in a verbatim fork and replayed only to the model that wrote it.
- Another extension that returns a replacement `systemPrompt` from `before_agent_start` in the child replaces the parent's prompt and loses the cache. After a compaction in the child, no inherited message remains, so the child sends its own prompt with the boundary as a prompt section.

In workflow runs that omit `context`, each `runs.run` child follows the global `defaultSubagentContext` when set, then its own `defaultContext`. Without the global setting, a fresh-default worker can run fresh beside a fork-default oracle. If the parent session file or current leaf is not available yet, implicit fork-default children run fresh. Pass explicit `context: "fork"` or `context: "fresh"` when you intentionally want one context for every child.

### Workflow steering

`runs.steer(key, message, options?)` targets a stable key already launched by `runs.run` or `runs.all`. It does not accept a raw run id. Options are `mode?: "steer" | "follow_up" | "auto"`, `index?: number`, and `ackTimeoutMs?: number`. The promise returns `{ key, state, requestId?, deliveryStatus?, targets?, error? }`, where `state` is `queued`, `delivered`, `missed`, or `failed`.

The workflow trace records the attempt and receipt. Always await, return, or include the promise in an awaited standard Promise combinator. Unawaited steering calls reject workflow completion after the side effect settles. `Promise.race` remains the rolling primitive. Foreground children are steered through their in-process session (`steer` and `auto` report `delivered` when that transport accepts the input; `follow_up` reports `queued` when accepted into Pi's queue). Async children use the file control inbox and report correlated consumption by the child, not merely inbox acceptance. Steering recovery is disabled in both cases.

For advanced rolling fanout, keep the launched `runs.run` promises in ordinary JavaScript data only when every promise is later observed with direct `await`, `Promise.race`, or `Promise.all`. `Promise.race` gives the next completed child, `runs.steer` can challenge a still-running keyed sibling, and `Promise.all` collects the rest. No separate `runs.start`, `runs.next`, or `runs.collect` API is exposed.

```js workflow
let pending = [
  { key: "writer", promise: runs.run("writer", { agent: "worker", task: "Draft the fix" }).then((result) => ({ key: "writer", result })) },
  { key: "reviewer", promise: runs.run("reviewer", { agent: "reviewer", task: "Review likely risks" }).then((result) => ({ key: "reviewer", result })) }
];
const first = await Promise.race(pending.map((child) => child.promise));
pending = pending.filter((child) => child.key !== first.key);
const target = pending[0];
const receipt = await runs.steer(target.key, "Use this early review:\n" + first.result.output, { mode: "auto" });
const rest = await Promise.all(pending.map((child) => child.promise));
return { first: first.key, rest: rest.map((child) => child.key), receipt };
```

### Output mode details

Use `outputMode: "file-only"` when a saved output may be large and the parent only needs a pointer. The returned text is a compact reference like `Output saved to: /abs/report.md (48.2 KB, 2847 lines). Read this file if needed.` Failed runs and save errors still return normal inline output for debugging.

In a workflow script, give each child an explicit output path when later script steps need a durable file reference. A child with only read-only tools, or with `acceptanceRole: "read-only"` whatever its tools, does not need direct filesystem access for `output`: it returns the complete artifact in its final response and the runtime persists it. Other children with mutation-capable tools retain the direct-write instruction. With `outputSchema`, the runtime persists the structured result as indented JSON instead of the final prose, unless the child wrote the file itself.

The `output` field is the API binding; a filename mentioned in task text (for example, `Write your findings to exactly this path: report.md`) is only instruction and does not override runtime routing. When a later workflow step or parent needs a durable file, set `output` on `runs.run`/`runs.all` and return the child’s `outputReference`, `outputPathMapping`, or `artifactPaths`; arbitrary literal strings returned by workflow JavaScript are not rewritten. Omitted child output may use a managed aggregate-derived sibling path.

Workflows get `await state.get(key)` and `await state.set(key, value)` through their default or explicit mission. Use them to share durable JSON values across later workflows attached with the same `missionId`. Each `set` takes the state-file lock and merges its key with the latest on-disk state. Missing keys return `undefined`, and the complete state file has a strict 256 KiB limit. `mission:false` workflows have no `state` global.

### Retained children

Completed workflow children from the current parent session stay addressable as retained children. `subagent_status({ view: "children" })` lists up to the last 10 with their run ids and explicit `resumable` or `not resumable` state. This workflow-only roster is not an exhaustive list of direct native children. Resume only rows reported `resumable`. When the exact run id of an intended direct child is known, inspect it with `subagent_status({ id: "<run-id>" })`; if status identifies the candidate, attempt `subagent_resume({ id: "<run-id>", message: "..." })`. Resume performs the authoritative eligibility check and may reject the attempt. Start a same-role fallback challenge, labeled as fallback, only when no known candidate exists or resume rejects eligibility. A later workflow continues a resumable child by passing `resume` instead of `agent`:

```js workflow
let writer = await runs.run("implement", { agent: "worker", task: "Implement the accepted contract" });
for (const pass of [1, 2]) {
  if (!writer.runId) throw new Error("writer did not return a retained run id");
  writer = await runs.run("followup-" + pass, { resume: writer.runId, task: "Revisit pass " + pass + ": " + writer.output });
}
return writer;
```

Each workflow key identifies one result lane. Use a new stable workflow key for every distinct retained resume pass; same-key calls are reused only when launch parameters are identical, and incompatible parameters are rejected.

Inside a workflow script, `await runs.run(key, { resume, task })` waits for the revived child to finish and returns its completed output and new `runId`. Each resume can return a new retained run id, so loops must continue from the latest returned `runId`. Without its own `output`, a workflow resume of a run that saved a report writes to `<key>.md` in the workflow's output directory (or `<name>.<key><ext>` next to the workflow's `output`), never over the resumed run's report, whether that run belongs to this workflow or not. If that name is the resumed run's own report, as when rerunning the same workflow and key, the first 8 characters of the workflow run id are added before the extension, so read the returned `savedOutputPath` instead of building the name. `subagent_resume` remains detached and returns a background-run receipt. Without its own `output`, it saves the revived report next to the original run's saved output as `<name>.<first 8 characters of the revived run id><ext>`, so the earlier report is kept; pass `options.output` to choose the path. When it revives a failed async workflow child (or a failed revival of one), the revived run becomes that key's latest run: workflow status adds `Revived → <run>: <state>` under the key, and keyed `resume: { workflowRunId, key, latest: true }` continues from it with lineage `[original, revived, ...]`. If the workflow was still running, the receipt it writes when it ends adds the revived runs to the key's lineage, and its completion notice keeps the child's failed result with the same `Revived →` line. The workflow's return value and state are not changed, notices already delivered are not rewritten, and a key accepts at most 16 chained revivals. Reviving a completed, paused, or stopped child does not change its key.

For a simple implementation challenge outside a workflow script, send the challenge through `subagent_resume({ id: "<retained-writer-run>", message: "Reconsider the implementation and make any better current-scope change." })` when `subagent_status({ view: "children" })` reports that retained writer as `resumable`, or attempt it after exact-id status inspection identifies a known direct-child candidate. Status is advisory; resume authoritatively checks eligibility and may reject missing recovery requirements. If there is no known candidate or resume rejects eligibility, start a same-role fallback challenge and record why it is a fallback. Use workflow `runs.run({ resume })` only when the script must await the revived writer output before the next step. Do not use `subagent_steer` as the sole challenge action for a completed retained child; `subagent_steer` with `mode: "follow_up"` only queues text for the next resume.

`resume` and `agent` are mutually exclusive. The revived child keeps its stored agent, model, and tool contract. `gate` is rejected on retained resume items because resume uses the retained child contract.

## Lane merge evidence and cleanup eligibility

`subagent_lane` updates an existing parallel handoff manifest at an explicit update boundary. It does not verify GitHub state, run Git commands, or remove worktrees. Pass the manifest path and its exact `runId` as `laneId`:

```ts
subagent_lane({
  op: "recordMerge",
  laneId: "<manifest-run-id>",
  handoffPath: "/path/to/handoff.json",
  merge: {
    prNumber: 123,
    reviewedHead: "<40-character-sha>",
    mergeCommit: "<40-character-sha>",
    treeEquivalent: true,
    postMergeChecks: "recorded",
    attestedBy: "operator",
    attestedAt: "2026-08-27T16:23:00.000Z"
  }
})
subagent_lane({
  op: "recordSupersession",
  laneId: "<manifest-run-id>",
  handoffPath: "/path/to/handoff.json",
  supersession: {
    supersededBy: "<replacement-lane-id>",
    attestedBy: "operator",
    attestedAt: "2026-08-27T16:23:00.000Z"
  }
})
subagent_lane({ op: "status", laneId: "<manifest-run-id>", handoffPath: "/path/to/handoff.json" })
```

The manifest stores one of these fail-closed eligibility states: `active` (an owning child is still running), `terminal-eligible` (complete merge evidence and recorded post-merge checks), `terminal-blocked` with a reason, `superseded-eligible` (an explicit replacement attestation), or `unknown` (missing or malformed evidence/manifest). Each attestation stores a digest of the manifest facts it covered; later group, worktree, or patch changes downgrade that evidence to `terminal-blocked` until it is recorded again. A terminal update recomputes a previously stored `active` state from the current child statuses and evidence. Conflicting reviewed heads and mismatched lane ids are rejected as stale. Existing workflow receipts remain immutable.

`op: "status"` renders the stored state and a copy-pasteable `subagent_worktree` cleanup plan call. It never runs that call. All cleanup planning, apply, and apply-time Git and ownership checks belong to `subagent_worktree` with `op: "cleanup"`; remote branch deletion and extension-side GitHub verification remain out of scope.

## Failed lane recovery and execution-mode boundaries

A failure in the subagent workflow, child launch, prompt runtime, extension loading, or child tooling setup is a lane infrastructure blocker, not permission to silently change execution mode. Stop and report the exact failure, run/status, and repo/cwd/worktree/branch/ref state. Before a same-protocol retry or asking the owner, verify the worktree is clean or capture the partial diff. Retry or fix the `subagent` path only through a clear same-protocol action.

For backlog lanes and other subagent-governed workflows, external/foreground/CLI fallback requires explicit owner approval. Do not silently switch to `interactive_shell`, `pi -ne`, Codex/Claude/Cursor CLI, a foreground agent, or another external mode. `interactive_shell` remains valid when the user explicitly requests visible foreground/CLI work or the task is outside the governed subagent protocol. Pi core may print a generic `pi -ne` extension-load hint; that out-of-repo hint is not protocol-approved fallback. A verified compaction abort may continue the retained child once on its already resolved model; it never selects another model.

## Command controls

`subagent_child_command` controls direct local native Pi children that explicitly select both `bash` and `subagent_command`, in foreground or async runs. It requires the owning parent session, a run `id`, an explicit `index` for multi-child runs, and the exact `toolCallId` for `yield` and `cancel`. Nested, external, and custom shell backends do not expose this controller. Custom bash extensions keep their own registered `subagent_command` tool. If a custom bash backend does not provide that tool, an explicitly required `subagent_command` remains available and reports an unsupported-backend error. Native supervisor command controls are unavailable for custom backends.

```ts
subagent_child_command({ op: "status", id: "<run-id>", index: 0 })
subagent_child_command({ op: "yield", id: "<run-id>", index: 0, toolCallId: "<call-id>" })
subagent_child_command({ op: "cancel", id: "<run-id>", index: 0, toolCallId: "<call-id>" })
subagent_child_command({ op: "status", id: "<run-id>", index: 0, toolCallId: "<call-id>" })
```

`yield` releases the selected blocking tool call without restarting the process. `cancel` aborts only that command through Pi's native bash cancellation; the child receives a tool error and can continue. `cancel_requested` acknowledges the request, while `cancelled` confirms the backend settled. A stale id never targets a later command. Pausing the whole run with `subagent_stop`'s `interrupt` remains separate.

Enable command controls by including both `bash` and `subagent_command` in the agent or call's `tools` allowlist. Tool ceilings and `excludeTools` still apply. Without this explicit selection, bash keeps its original tool schema and backend; no command controller, inbox watcher, or command-state writes are added. Inside an enabled child:

```ts
bash({ command: "npm run dev", yieldTimeMs: 1000 })
subagent_command({ action: "status", toolCallId: "<returned-call-id>", waitMs: 1000 })
subagent_command({ action: "cancel", toolCallId: "<returned-call-id>", waitMs: 1000 })
```

`yieldTimeMs` and `waitMs` range from 0 to 30,000 milliseconds. Omitting `yieldTimeMs` preserves completion-waiting behavior. Yielded handles are not successful exits. Status includes running/yielded/cancel-requested states and completed/failed/cancelled terminal states, a bounded output tail, and Pi's full-output file path when available. Recent terminal history retains 20 commands; active commands remain tracked.

Commands remain owned by the child session. Normal completion with unfinished commands cancels them and fails the run. Interrupt, stop, timeout, and disposal clean up owned commands. Controls do not transfer processes out of the child or create detached services. Native bash `timeout` remains command-scoped; `toolTimeoutMs` covers an open tool call and does not become a yielded process deadline.

## Acceptance gates

Every run resolves an effective acceptance policy. Callers may omit `acceptance` for the inferred default, or set it on single runs, top-level parallel task items, chain steps, static parallel tasks, and dynamic fanout templates.

Checked writers reject staged files by default. When a parent intentionally starts a single writer with reviewed staged content, opt in with `acceptance: { level: "checked", preserveStagedIndex: true }`. The host captures the repository-wide index tree immediately before each launch (including each retained resume) and accepts only if `git write-tree` produces the same tree at completion. Working-tree-only fixes are allowed; child-created staging is rejected. Capture or terminal Git failures, including an unavailable or unmerged index, fail closed. This option does not stage or restore files and should not be used for concurrent writers sharing one worktree.

Prefer an inline JSON object. JSON-encoded object strings are tolerated only during input normalization; invalid strings fail closed. `true` is invalid. Supported evidence kinds are `changed-files`, `tests-added`, `commands-run`, `validation-output`, `residual-risks`, `no-staged-files`, `diff-summary`, `review-findings`, and `manual-notes`. For example: `{level:"checked",evidence:["commands-run","changed-files"],review:{required:true}}`. Evidence levels end at `verified`; independent review is a separate gate, not a stronger evidence level.

```ts
{
  agent: "worker",
  task: "Implement the fix",
  options: {
    acceptance: {
      level: "verified",
      criteria: ["Patch the bug without widening scope"],
      evidence: ["changed-files", "tests-added", "commands-run", "residual-risks", "no-staged-files"],
      verify: [{ id: "focused", command: "npm test", timeoutMs: 120000 }]
    }
  }
}
```

A direct tool call passes `acceptance` inside `options`; a workflow `runs.run` item passes it as a plain field.

### One-command gates

When one host-run command is the entire verification contract, use the `gate` shorthand instead of a full `acceptance` object:

```js workflow
return runs.run("impl", { agent: "worker", task: "Implement the fix", gate: "npm test" });
```

`gate` normalizes to verified acceptance with that single command, so the runtime executes it on the host and records the result as evidence. Verification results are memoized per tracked workspace state and effective environment, so an unchanged tree does not rerun the same command. Use explicit `acceptance.verify` when you need multiple commands, timeouts, or custom criteria. `gate` rejects `acceptance` except `false` (treated as omitted), and rejects retained `resume` items. With `worktree: true`, the gate runs inside the child's managed worktree.

### Typed gates

A gate given as `{ command, output: "json" }` runs like a string gate, and then parses the command's stdout:

```js workflow
return runs.run("review", {
  agent: "reviewer", task: "Review the change", output: "reports/review.md", outputMode: "file-only",
  gate: { command: "classify --report reports/review.md", output: "json",
          schema: { type: "object", properties: { verdict: { enum: ["ok", "blocked"] } }, required: ["verdict"] } }
});
```

- The command runs after the child's output file is saved, in the child's cwd or managed worktree, so it can read what the child wrote.
- A passing command must print one JSON document on stdout (at most 12,000 characters). The parsed value becomes `result.structuredOutput`, is recorded on the verify run as `structuredOutput`, and is projected into `status.json`. When `schema` is given, the value must validate against it.
- Empty, truncated, non-JSON, or schema-invalid stdout marks the gate `failed` with a `structuredOutputError`; explicit acceptance then fails the run, exactly as a non-zero exit would. The verdict is never silently dropped.
- Typed gates are never memoized: their input (a report, a log) can change without the tracked tree changing.
- `output: "json"` cannot be combined with an `outputSchema` from any source: the launch `outputSchema` param or the agent's frontmatter, paired with `gate`, an explicit `acceptance.verify` entry, or the agent's `defaultAcceptance`. Preflight rejects the launch and names both sources. A child has exactly one structured-output source.
- `runs.lanes` treats a bridged `structuredOutput.verdict === "blocked"` like any other blocked stage. Scripts read the value as `result.structuredOutput`.

### Levels and inference

Acceptance evidence levels are `auto`, `none`, `attested`, `checked`, and `verified`. `acceptance: "auto"` is the default.

Automatic inference uses only the declared structured role: `acceptanceRole: "writer"` infers checked evidence, with `review: { agent: "reviewer", required: true }` for async and dynamic writers; `"read-only"` infers none; and an omitted role infers lightweight attestation. Task wording, risk vocabulary, and agent names do not affect inference. Explicit acceptance can raise or add policy, while `{ level: "none", reason: "..." }` disables inferred gates according to the existing policy rules.

Agent frontmatter or `subagents.agentOverrides` may set `acceptanceRole`. The role affects acceptance inference and, with `output`, tells a `read-only` child to return the artifact instead of writing the file; it does not change tool access. Review is a separate gate configured with `acceptance.review`.

Edge cases:

- The bare string `"none"` is rejected; use `{ level: "none", reason: "..." }` instead.
- `acceptance: false` is accepted only as a deprecated shorthand for disabling gates.
- For reviewer/read-only calls, omit `acceptance`.
- The explicit value `"reviewed"` is not a policy level: it remains schema-recognized only so semantic preflight can explain the mistake without spawning a child. `acceptance: { level: "checked", review: { required: true, agent: "reviewer" } }` only records that a writer result needs review: the run ends `review-required` instead of `checked`, and that does not fail it. The runtime does not launch the named reviewer, and no call can hand a reviewer's result to this gate, so the run never becomes `reviewed`. To have a writer's work reviewed, run the reviewer as its own step, for example in a workflow script that passes the writer's result to a `reviewer` child, and set `review: { required: false }` on the writer if it would otherwise require review.
- With `agentContract: { version: 1 }`, omitted, `"auto"`, and `false` mean no acceptance request for that run; explicit acceptance is reported separately from execution.

### Evidence status

Acceptance provenance is stored separately from child prose. `evidenceStatus` preserves evidence progress when the overall status is waiting on or has completed review:

- `claimed`: child finished but did not provide structured evidence.
- `attested`: child returned a structured acceptance report.
- `checked`: runtime structural checks passed, such as required evidence and no staged files.
- `verified`: configured runtime verification commands passed. Child-reported command success does not count.
- `review-required`: required evidence passed and the policy requires review. The runtime cannot take in a reviewer's result yet, so the run keeps this status.
- `reviewed`: an independent reviewer result is present and has no blockers.
- `rejected`: attestation, structural checks, verification, or review failed.

### The acceptance report

For `attested` or stricter levels, the child prompt includes a standardized acceptance section and asks for a fenced `acceptance-report` JSON block. Reviewer/read-only inference resolves to `none`, so it does not add this section; explicit acceptance still does. With `outputSchema`, set `acceptance.report: "on"` to require the same report in the final `structured_output` call, or `"off"` to keep the fenced-report path. Omitting `report` preserves the default behavior. Runs without `outputSchema` never gain a standalone structured-output tool from this option.

The parser canonicalizes known enum synonyms, snake_case report keys and wrappers, underscore fence tags, unambiguous scalar arrays, string booleans, and criterion-id separators. Unknown or ambiguous keys and enum values fail with field-level diagnostics. Explicit empty `changedFiles` and `testsAddedOrUpdated` arrays are recorded as not applicable; missing fields and empty required command or validation evidence still fail.

Acceptance fences are removed from normal output artifacts, while the raw child transcript remains intact and per-child metadata stores the complete acceptance ledger and parsed report. Explicit failed gates fail the run. Inferred gates remain observable without failing the run.

## Herdr project panes

Herdr project panes are peer Pi sessions opened by this Pi session with `subagent_project`:

```ts
subagent_project({ op: "open", cwd: "/path/to/repo", message: "Start in this project." })
subagent_project({ op: "status", cwd: "/path/to/repo" })
subagent_project({ op: "close", cwd: "/path/to/repo" })
```

The saved pane binding is pane-level only. The parent can refresh status, focus the saved pane when Herdr reports a tab or workspace id, or close it after Herdr verifies ownership and `agent_status: "idle"`. It cannot inspect, steer, or stop subagents inside that peer session. Stale or opaque Herdr metadata stays unknown and fails closed.

Inline status counts active current-session work and Herdr project panes. Use Herdr itself or the project-pane API to focus or close project panes.

## Orca progress tabs (experimental observer)

Orca progress tabs are a global, opt-in observer, not an agent runner. Enable them in the extension config:

```json
{ "orcaProgressTabs": { "enabled": true } }
```

Foreground and background children keep running through their normal native Pi or `external-cli` path. For each top-level subagent call, the observer asks Orca to create one background terminal tab in the owning worktree and mirrors progress into it. Parallel and chain children share that tab and are separated by child headers. Titles receive a persistent worktree-local sequence number, including across separate workflow calls. Creates for the same worktree are serialized in that sequence so tabs appear to the right in order (`1`, then `2`, then `3`) instead of racing. Model/startup retries reuse the same observer. Attaching an already-running async root does not create a duplicate child tab. Terminal control sequences are removed at the viewer sink across read boundaries. Each mirror is capped at 1 MiB and truncates when the cap or stream backpressure is reached. After the run finishes, its viewer returns to the terminal shell instead of ending the terminal session, so the tab and scrollback remain until the user closes them. Successful native Pi runs with a known session append a safely quoted removal command for the exact verified session path; unsuccessful and sessionless runs append only their terminal status.

The observer supports macOS and Linux and is disabled on Windows. It requires executable `orca` on `PATH` (or `PI_SUBAGENT_ORCA_BINARY`) and a running Orca runtime that recognizes the cwd. Availability and tab creation are best-effort: failures never fail, stop, or delay the subagent. When possible, the observer writes a passive manifest under `<worktree>/.pi/subagents/views/orca/`; the manifest is display metadata only, not a lifecycle or control source. Set `orcaProgressTabs.enabled` to `false` to guarantee that no Orca command or tab is created.

Agent profile `runner.type` supports native Pi (the default), `external-cli`, and `external-job`. Orca is intentionally not a profile runner and does not own subagent execution, completion, cancellation, artifacts, or result delivery. External-job providers can optionally expose `followUp(input)` so a completed provider job can continue its parent conversation through `subagent_resume({ id: "<run>", message: "..." })`.

## External CLI agent profiles

Agent profiles can opt into a local one-shot command instead of a Pi child. External runners add no install dependency, but the configured executable must exist at runtime. They are async-only, receive one combined system/task prompt over stdin, and use argv arrays without a shell:

```yaml
runner:
  type: external-cli
  command: node
  args: ["./scripts/local-reviewer.mjs"]
  promptDelivery: stdin
async: true
```

Supported: status artifacts, stdout/stderr logs, timeout, and stop. Full stdout and stderr are written to log files, while the in-memory final stdout response and stderr error are limited to their last 64 KiB.

A code-owned adapter (`adapter: claude-code-writer` and the others in [agents.md](agents.md#claude-code-profiles)) records a `safety` block and a `safetySource: { measured: false, command }` beside it. The block is the adapter's profile, not a measurement, so a wrapper `command` that changes the CLI's argv can grant something else; see [Safety record and wrapper commands](agents.md#safety-record-and-wrapper-commands).

Intentionally unsupported: native Pi child options such as model override, structured output, acceptance/agent contract, tool budgets, fast mode, fork context, skills, or native Pi tools unless the runner explicitly implements them. Foreground/clarify, steer/resume/interrupt-as-pause, and nested subagents are also unsupported.

## Session sharing

Pass `share: true` in `options` to export a full session to HTML, upload it to a secret GitHub Gist through your `gh` credentials, and return a `https://shittycodingagent.ai/session/?<gistId>` URL.

A secret Gist is unlisted, not private: anyone with the link can read it, and nothing asks before the upload, so treat `share: true` as publishing. With `context: "fork"`, the parent conversation is included. Setting `disabledFeatures: ["session-sharing"]` turns sharing off for an install.

```ts
subagent({ agent: "scout", task: "...", options: { share: true } })
subagent_workflow({ file: "./review.js", options: { share: true } })
```

This is disabled by default. Session data may contain source code, paths, environment variables, credentials, or other sensitive output. You need `gh` installed and authenticated.

## Reviewed worktree cleanup

`subagent_worktree` with `op: "cleanup"` first saves a plan without removing anything:

```ts
subagent_worktree({ op: "cleanup", repo: "/path/to/repo", mode: "plan" })
subagent_worktree({ op: "cleanup", repo: "/path/to/repo", mode: "apply", planId: "<reviewed-plan-id>" })
```

Apply uses the existing `authorityPolicy.discardWorktree` (`confirm` by default). It checks the saved plan's repository, hash and 30-minute expiry, then rechecks only reviewed candidates under a repository lock shared with retained resume admission. Only a clean, contained, provably owned terminal worktree with durable evidence can be removed. Dirty or untracked files, ignored files, Git locks, active ownership, recorded native session dependencies, retained resume admission, changed heads and missing artifacts keep the tree. Every local branch is retained; apply never forces removal or prunes unrelated Git metadata.

Cleanup also requires the canonical base directory recorded when the worktree was created. Older handoffs without that proof remain kept; planning never infers it from the current location. A path redirected outside its creation directory or an invalid handoff manifest prevents removal. Apply validates the full manifest under its write lock before recording a removal attempt or invoking Git.

The plan is claimed once before deletion and records progress in a durable receipt. Repeating a claimed plan displays its receipt without attempting more removals. It can repair a journaled removal's handoff fact only when that directory and Git registration are both gone; a recreated path is retained. After an interruption, inspect the receipt and create a fresh plan for additional work. Cleanup failures leave child outcomes and artifacts intact. `subagent_worktree` with `op: "discard"` remains the separate explicitly authorized destructive discard operation.

## Measurements

### Cold start

Does an agent that has never seen these tools find the right one on its own? Twelve fresh Pi sessions got a small repository with three bugs, each with a failing test. The sessions had no skills, no AGENTS.md, and no extensions besides pi-subagents and their model provider. Three prompts each ran twice on Claude Opus 5.5 (high thinking) and twice on Claude Sonnet 5: one asked why one failing test fails, one asked to fix one bug and have the fix reviewed, and one asked to fix all three bugs with subagents.

| | Result |
|---|---|
| Sessions that launched the right agents and got the right result | 12 of 12 |
| First launch with no lookup before it | 12 of 12 |
| Failed calls to the subagent tools | 0 of 18 |
| Why-does-this-test-fail prompt: `scout` launched on the first turn, right cause found | 4 of 4 |
| Fix-and-review prompt: a `worker`, then a review once the worker had finished | 4 of 4 |
| Three-bug prompt: one `subagent` call with three `tasks`, tests passing afterwards | 4 of 4 |
| Three-bug prompt on Opus: tokens the parent sent before the first child / whole run | about 11,500 / about 27,500 to 28,200 |

A second test checked the management tools. Six prompts each ran once on the same two models: redirect a running child, continue a finished one, stop one, wait for two parallel children, answer a child's question, and list the agents and describe one.

| | Result |
|---|---|
| Right tool with accepted fields on the first try | 12 of 12 |
| Requested outcome happened | 12 of 12 (asked to stop a child, one Sonnet session paused it instead; the child ended and did not finish its task) |
| Failed or refused calls to the subagent tools | 0 |

The samples are small: one or two runs per prompt and model, two models, small fixtures, and no project instructions or custom agents. They don't measure larger or coupled work, other models, or sessions with many agents. Token counts include cached tokens. Measured with Pi 1.7.0 on build `b4c617ed`; since then a few more fields made the tools about 50 tokens larger.
