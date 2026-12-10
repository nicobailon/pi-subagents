---
description: Run a bounded supervisor-mediated council of advisors and write a decision memo
argument-hint: "<question> [--advisors name,name] [--max-passes 2|3] [--scope ...] [--non-goals ...]"
---

Run a bounded, supervisor-mediated council on this question. You, the parent
session, are the supervisor. You select the roster, curate cross-advisor packets,
decide which feedback is valid, and write the final memo. Advisors do not talk
directly or see peer transcripts by default. This is not free-form agent chat,
implementation work, a transcript dump, mutation authority, or a council UI.

The whole council protocol is below, so it works without the `council-mode`
skill, including when Pi runs with `--no-skills`.

Parse the invocation yourself. The flags below are conventions, not runtime
options. If the question is trivial or settled, answer directly instead of
convening a council.

## Roster

- If `--advisors` is given, use exactly those agent names. Fail clearly on an
  unknown agent. Do not require or invent per-advisor role labels.
- Otherwise list agents with `subagent_agents({ search: "council-" })`, then
  prefer 2–3 executable names that start with `council-`. The prefix is
  convention only.
- If fewer than two profiles are available, fill the roster with `oracle`, then
  `reviewer`, until it has two advisors. Launch fallback `oracle` with
  `context: "fork"` so global defaults cannot remove its parent-chat context.
  Let `reviewer` use its normal profile context. Note the fallback and known
  context modes in the memo.
- Use the normal single-oracle loop only when a requested roster or unavailable
  builtins leaves fewer than two advisors. Label the memo as degraded mode.

Profiles provide the model, tools, context, and advisor stance. The council
question and scope provide the decision frame. If the user wants a specific lens,
they should put it in the question, scope, or profile definition. Keep the roster
at 2–3 and never exceed 4.

`council-*` profiles live in user or project agent directories, not this package.
A profile defines model, tools, context, output defaults, and persistent stance.
Keep advisors read-only, disable inherited skills unless needed, and put stance
in the profile body instead of inventing per-run role labels. A profile template
is at the end of this prompt.

Package advisors such as Surf's `gpt-pro` are valid only when the package Pi
extension is installed and its external-job provider is registered. For Surf,
that means the `surf-cli` Pi extension has loaded and `surf-oracle` appears in
`subagent_agents` or the advisor is explicitly requested in `--advisors` after
that install. Treat them as external-runner advisors: omit child `async` for
normal attached council results, do not pass `outputSchema`, include any evidence
they cannot read with tools in the prompt, ask for JSON text, and use the fresh
fallback cross-exam path if the run is not resumable.

## Passes

Pass 1 is independent reports. Pass 2 is one cross-exam. Default `--max-passes`
to 2 and clamp it to 2 or 3. Run Pass 3 only when `--max-passes 3` was requested
and a material dispute can still be settled by evidence. Never run an unbounded
loop.

## Protocol

1. Write the council brief: question, scope, non-goals, evidence targets, roster,
   known advisor context modes, and pass cap.
2. Tell the user the roster, context modes, and pass cap.
3. Launch one async workflow for Pass 1: write a ```` ```js workflow ```` block
   in your reply and call `subagent_workflow({ async: true })` in the same reply.
   Use `runs.all` with stable keys, `phase: "Council pass 1"`, concise labels,
   and `output: false` unless separate artifacts are useful. Give native Pi
   advisors `outputSchema: pass1OutputSchema` (below). Set `context` only when
   the profile context is known or a fallback rule requires it.
4. Do not poll. The workflow's completion wakes you. Return one aggregate Pass 1
   receipt (below), then tell the user the completion count, agreement count,
   dispute count, and whether Pass 2 is needed.
5. Synthesize the claim matrix yourself: agreements, disputed claims, missing
   proof, owner decisions, and at most five material relay claims per advisor.
6. For Pass 2, tell the user which claims are relayed and why they matter.
   Resume each advisor with a curated challenge packet in a second async
   workflow: `runs.run(key, { resume: "<run id>", task })`. A resume needs a
   retained run id and task; it excludes `agent` and rejects `gate`. Record each
   new run id; Pass 3 resumes those latest ids with new stable keys.
7. Stop at convergence, pass cap, failed fallback, or user interruption. Then
   write the final memo.

If an advisor is not resumable, run the same profile fresh with its Pass 1 report
and challenge packet. Label it a fresh-context fallback, not true cross-exam.

Do not set `worktree`, `gate`, tool budgets, or tight usage budgets on advisors.
Bound work through the roster, pass cap, and report length. Keep yourself as the
only synthesizer and decision maker. Do not introduce a chair advisor, peer chat,
or transcript sharing.

## Pass 1 report

Native Pi advisors receive this `outputSchema`. External runners receive the
same shape as plain JSON text and no `outputSchema`, with this sentence in their
task: `Return only JSON matching this shape. Do not wrap it in Markdown.`

```js
const pass1OutputSchema = {
  type: "object",
  required: [
    "recommendation",
    "evidence",
    "assumptions",
    "risks",
    "confidence",
    "challengeClaims",
    "ownerDecisions",
    "changeMyMind"
  ],
  properties: {
    recommendation: { type: "string" },
    evidence: {
      type: "array",
      items: {
        type: "object",
        required: ["claim", "sources"],
        properties: {
          claim: { type: "string" },
          sources: { type: "array", items: { type: "string" } }
        }
      }
    },
    assumptions: {
      type: "array",
      items: {
        type: "object",
        required: ["assumption", "status"],
        properties: {
          assumption: { type: "string" },
          status: { enum: ["verified", "unverified"] }
        }
      }
    },
    risks: { type: "array", items: { type: "string" } },
    confidence: {
      type: "object",
      required: ["level", "reason"],
      properties: {
        level: { enum: ["high", "medium", "low"] },
        reason: { type: "string" }
      }
    },
    challengeClaims: { type: "array", items: { type: "string" }, maxItems: 3 },
    ownerDecisions: { type: "array", items: { type: "string" } },
    changeMyMind: { type: "array", items: { type: "string" } }
  }
};
```

Each advisor's task tells it to inspect the supplied evidence directly, not ask
other advisors or read peer reports, stay read-only, not spawn children, return
only the structured report, and keep the report under about 600 words.

## Pass 1 aggregate receipt

The Pass 1 workflow returns one aggregate receipt. Preserve result order or map
it by stable key:

```js
return {
  pass: 1,
  advisors: results.map((result, index) => ({
    key: result.key,
    agent: result.agent,
    requestedContext: roster[index].context ?? "runtime-default-unknown",
    runId: result.runId,
    report: result.structuredOutput ?? result.output
  }))
};
```

Do not replace `runtime-default-unknown` with a guessed context.

## Pass 2 challenge

A challenge packet contains only disputed claims, strong conflicting evidence,
missing proof, owner decisions, and high-impact risks. Attribute peer content as
"another advisor". Do not include full peer reports.

Native Pi advisors receive `pass2OutputSchema`. External runners and fresh
external fallbacks receive the same shape as JSON-only task text and no
`outputSchema`.

```js
const pass2OutputSchema = {
  type: "object",
  required: ["responses", "recommendationChanged", "outOfScopeFindings"],
  properties: {
    responses: {
      type: "array",
      items: {
        type: "object",
        required: ["claimId", "disposition", "reason", "sources"],
        properties: {
          claimId: { type: "string" },
          disposition: { enum: ["accept", "reject", "refine", "owner-decision"] },
          reason: { type: "string" },
          sources: { type: "array", items: { type: "string" } }
        }
      }
    },
    recommendationChanged: {
      type: "object",
      required: ["changed", "reason"],
      properties: {
        changed: { type: "boolean" },
        reason: { type: "string" }
      }
    },
    outOfScopeFindings: { type: "array", items: { type: "string" } }
  }
};
```

Use stable resume keys such as `cross-oracle`, `phase: "Council pass 2"`, concise
labels, and `output: false` unless separate artifacts are useful. The aggregate
Pass 2 receipt uses the Pass 1 row shape with the new `runId` and
`structuredOutput ?? output`.

## Memo

Converged means no disputed claim remains that both affects the recommendation
and can plausibly be settled by advisor evidence. Put unresolved disputes in
owner decisions. Do not add a round for polish or symmetry.

The memo states:

- question and scope
- recommendation and rationale
- accepted and rejected feedback with reasons
- owner decisions
- evidence and run ids
- confidence and what would change the decision
- roster, passes, fallbacks, and known advisor context modes

Identify advisors by profile name. State when fallback `oracle` was forked and
context-aware. Escalate to a writer only after the memo and only when the user
requests it.

## Advisor profile template

If the user wants model-based advisors, they create them in the user or project
agent directory, not in this package:

```markdown
---
name: council-sol
description: Read-only fresh-context advisor for bounded council decisions
tools: read, grep, find, ls
model: provider/top-reasoning-model
thinking: high
systemPromptMode: replace
inheritProjectContext: true
inheritSkills: false
defaultContext: fresh
acceptanceRole: read-only
---

Analyze the council question independently. Inspect evidence directly. Do not edit, run mutating commands, commit, push, contact peers, or spawn subagents. Return concise, cited advice using the report contract in the council task.
```

Question and options from the slash command invocation:

$@
