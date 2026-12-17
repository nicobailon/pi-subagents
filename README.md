<p>
  <img src="https://raw.githubusercontent.com/nicobailon/pi-subagents/main/banner.png" alt="pi-subagents" width="1100">
</p>

# pi-subagents

`pi-subagents` lets Pi delegate work to focused child agents. Use it for code review, scouting, implementation, parallel audits, saved workflows, background jobs, and anything else that benefits from a second or third set of model eyes.

## What's new in 0.91

https://github.com/user-attachments/assets/74410ddc-5e59-4dcd-94c8-c4d50519c2f3

Your agent gets nine small tools in place of 0.90's one large tool and its skill. `subagent` starts children, and `subagent_agents`, `subagent_status`, `subagent_steer`, `subagent_resume`, `subagent_stop`, `subagent_wait`, `subagent_reply` and `subagent_workflow` manage them. Every field is declared, so the tools work the same on every model. Schedules, missions, agent files and the other rarely used features are tools that Pi's tool search loads only when your agent needs them. Once your agent delegates, it uses less than a third of the context 0.90 did (about 2,300 tokens for the nine tools and `contact_supervisor`), with every feature kept. In an interactive session, background runs without a `timeoutMs` no longer stop at 30 minutes; your agent gets a check-in instead. If your AGENTS.md, prompts or permission rules name the `subagent` tool or load the `pi-subagents` skill, see the [changelog](CHANGELOG.md) for what to change, and for everything else.

## Install

```bash
pi install npm:pi-subagents
```

That is the only required step. pi-subagents needs Pi 1.2.0 or newer. Background children use the host's SDK: npm Pi keeps its detached Node runner; the official Pi 1.2.0 Linux x64 standalone release loads the same runner through Pi's embedded SDK, without a separate SDK install. See [Standalone background execution](docs/standalone-background.md) for the supported boundary and validation gate.

## Try this first

You do not need to create agents, write config, or learn slash commands. After installing, ask Pi in plain language:

```text
Use reviewer to review this diff.
```

```text
Ask oracle for a second opinion on my current plan. Challenge assumptions and tell me what I might be missing.
```

```text
Use scout to understand this code based on our discussion, then ask me clarification questions.
```

```text
Run parallel reviewers: one for correctness, one for tests, and one for unnecessary complexity.
```

That is enough to start. Pi decides whether to call the `subagent` tool, which agent to use, and how to compose the work.

## How it works

Pi is the parent session. A subagent is a focused child Pi session with its own job.

When you ask for a subagent, Pi starts the child, gives it the task, and brings the result back. Foreground children run as sessions inside the parent Pi process and stream in the conversation. Background children run as sessions inside a detached runner process that keeps working and can be checked later. Child token/cost usage is recorded per provider/model in the parent session's usage entries; the tool result's own `usage` keeps only the residual, so `/session` can attribute child spend without double counting it.

Every session without Pi's codemode declares nine small tools, plus `contact_supervisor`, and they never change during the session:

| Tool | What it does |
|------|--------------|
| `subagent` | Starts one child with `agent` and `task`, or several in parallel with `tasks`. A background run wakes your agent when it finishes. |
| `subagent_agents` | Lists the agents you can launch, or describes one. |
| `subagent_status` | Shows runs and child questions, or one run. |
| `subagent_steer` | Redirects a running run. |
| `subagent_resume` | Continues a finished or paused run. |
| `subagent_stop` | Ends runs, or pauses them for a later resume. |
| `subagent_wait` | Waits for runs to finish, when the same turn needs the result. |
| `subagent_reply` | Answers a child's question. |
| `subagent_workflow` | Runs a workflow script: steps in order, in parallel, or both. |

Together they take about 2,300 tokens per request (measured on Claude). In a test with no skills or project instructions, fresh agents asked to use subagents launched the right agents in all 12 sessions, and none of their calls to these tools failed ([how it was measured](docs/tool-reference.md#cold-start)). When to delegate is up to you and your project instructions; the tools only say what they do.

With Pi's codemode on at a session's first request, the session declares only `subagent` and `subagent_wait`, about 1,050 tokens per request, and your agent calls the other seven from codemode scripts; see [Configuration](docs/configuration.md#the-subagent-tools).

Schedules, missions, worktree cleanup, agent files and the other rarely used features are tools of their own that are not declared up front. Your agent finds them with Pi's tool search, by what it wants to do, such as "schedule". pi-subagents adds Pi's tool search to the session for this, which adds about 267 tokens per request, and a search loads up to eight of these tools at once: about 2,800 tokens once per session on Claude, read from the prompt cache afterwards. Pi includes tool search unless it is started with `--no-extensions` or its settings remove it; then these tools are declared from the start and take about 4,100 tokens per request; see [Configuration](docs/configuration.md#the-subagent-tools).

Installing the extension does not start an automatic reviewer in the background. If you want every implementation reviewed, say so in your prompt or project instructions:

```text
When you finish implementing, run a reviewer subagent before summarizing.
```

### Delegating by default

Paste this block into your project's `AGENTS.md` to make a session hand searches and larger changes to subagents without being asked, which keeps its own context small:

```markdown
## Delegation
- Decide whether to delegate before you read any code.
- Broad searches (where something is handled, every caller of a function): launch a `scout`.
- A change that touches more than three files: launch a `worker` with the goal; don't read those files first.
- Independent parts: one subagent each, launched in parallel.
- A quick lookup in one file or a one-line edit: do it yourself.
- Don't redo a subagent's work to check it; read only the lines its report cites.
- You keep the decisions and write the final answer.
```

With it, broad searches went to a `scout` in every test run, and a change across seven files went to a `worker` on Claude Opus 5.5. Claude Sonnet 5 followed it for searches but made the larger change itself, and quick lookups and one-line fixes stayed in the parent on both models. [How it was measured](docs/delegation-recipe.md)

## Builtin agents

The extension ships with agents you can use immediately:

| Agent | Use it when you want... |
|-------|--------------------------|
| `scout` | Fast local codebase recon: relevant files, entry points, data flow, risks. |
| `researcher` | Web/docs research with sources and a concise research brief. Requires [pi-web-access in the child](docs/agents.md#web-research-prerequisites). |
| `evidence-auditor` | Independently checks whether important research claims are supported by their sources. Requires [pi-web-access in the child](docs/agents.md#web-research-prerequisites). |
| `worker` | Implementation work. Edits files, validates, escalates unapproved decisions instead of guessing. |
| `reviewer` | Read-only code review against the task/plan, tests, edge cases, and simplicity. |
| `oracle` | A second opinion before acting. Challenges assumptions without editing. |
| `delegate` | A lightweight general delegate that behaves close to the parent session. |

Rule of thumb: `scout` before you understand the code, `researcher` before you trust external facts, `evidence-auditor` before you rely on important research, `worker` to implement, `reviewer` to check, and `oracle` when the decision itself feels risky.

## Common workflows

The package includes `/council` and `council-mode`, plus documented model-based
`council-*` profile examples that you add in your own agent directory.

| Want | Ask naturally |
|------|---------------|
| Get a second opinion | "Ask oracle to review this plan and challenge assumptions." |
| Solve a hard problem | "Use oracle to investigate this bug before we edit." |
| Review a diff | "Use reviewer to review this diff." |
| Run parallel reviewers | "Run reviewers for correctness, tests, and cleanup." |
| Debate a material decision | "Use `/council` with model-based advisors to compare this decision." |
| Implement then review | "Implement this, then review it." |
| Review until clean | "Run a review loop on this change with a max of 3 rounds." |
| Execute a plan carefully | "Have worker implement this approved plan, then run reviewers and apply the feedback." |
| Scout before planning | "Use scout to inspect the auth flow before planning." |
| Run in the background | "Run this in the background." |
| Use a saved workflow | "Run the review chain on this branch." |
| Browse agents | "Show me the available subagents." |
| See running work | "Show active async runs." or "Show the subagent fleet." |
| Check setup | Run `/subagents-doctor`. |

For implementation work, the recommended loop is `clarify → scout → worker → fresh reviewers → worker`. Packaged prompt shortcuts like `/parallel-review` and `/review-loop` make these patterns repeatable — see [Workflows](https://github.com/nicobailon/pi-subagents/blob/main/docs/workflows.md).

## Where running work shows up

Foreground runs stream progress in the conversation. Background runs keep working after control returns to you.

In the TUI, a persistent FleetView below the editor keeps active work visible. `/subagents-fleet` opens a live inspector where you can browse children, read transcripts, steer a running child, or stop a run. You can also just ask: "Show me the current async runs."

Details, keybindings, and the machine-readable run artifacts are in [Observability](https://github.com/nicobailon/pi-subagents/blob/main/docs/observability.md).

For bounded orchestration, `maxSubagentSpawnsPerRun` limits cumulative logical children in one run tree. It defaults to 64 and stays separate from active concurrency and the session-wide cumulative spawn budget. See [Configuration](https://github.com/nicobailon/pi-subagents/blob/main/docs/configuration.md#maxsubagentspawnsperrun).

## If something feels off

```text
/subagents-doctor
```

It checks the setup of subagents and intercom.

For installed-version help, use `/subagents-guide [topic]`. The default topic is `overview`; available topics are `overview`, `workflows`, `agents`, `missions`, `observability`, `tool-reference`, `configuration`, `models`, `watchdog`, `extension-api`, and `council`.

## Documentation

The full reference lives in `docs/`:

| Doc | What's in it |
|-----|--------------|
| [Agents](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md) | Custom agents, frontmatter reference, overriding builtins, tools, extensions, skills, per-agent memory. |
| [Models](https://github.com/nicobailon/pi-subagents/blob/main/docs/models.md) | Single-model selection and launch, defaults, per-role overrides, recommended tiering, thinking levels, model scope enforcement, profiles. |
| [Workflows](https://github.com/nicobailon/pi-subagents/blob/main/docs/workflows.md) | Orchestration patterns, prompt shortcuts, scripted workflows, worktree isolation, child-to-parent coordination, the recursion guard. |
| [Watchdog](https://github.com/nicobailon/pi-subagents/blob/main/docs/watchdog.md) | The opt-in adversarial change reviewer, scope monitoring, LSP checks, and child tool permissions. |
| [Tool reference](https://github.com/nicobailon/pi-subagents/blob/main/docs/tool-reference.md) | The nine tools and their fields, the rarely used tools that tool search loads, launch options, acceptance gates, external CLI runners. |
| [Observability](https://github.com/nicobailon/pi-subagents/blob/main/docs/observability.md) | FleetView, the fleet inspector, lifecycle artifacts, events, logs, session sharing. |
| [Missions and schedules](https://github.com/nicobailon/pi-subagents/blob/main/docs/missions.md) | Durable mission records, delivery receipts, timed and recurring runs. |
| [Configuration](https://github.com/nicobailon/pi-subagents/blob/main/docs/configuration.md) | Every `config.json` key and environment variable. |
| [Extension API](https://github.com/nicobailon/pi-subagents/blob/main/docs/extension-api.md) | The RPC, delegation API, preflight, capability ceilings, [trusted workflow resources](docs/extension-api.md#trusted-workflow-resources), background-work providers, Herdr integration. |
