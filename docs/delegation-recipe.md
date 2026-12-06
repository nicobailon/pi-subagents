# How the delegation block was measured

pi-subagents lets a Pi session, the parent, start child sessions called subagents and hand them work. The built-in `scout` subagent reads and searches code; the built-in `worker` makes changes. The [README](../README.md#delegating-by-default) offers a short block for a project's `AGENTS.md` that tells the parent when to hand work to them. This page describes how that block was tested and what happened.

## The test

Each test was a fresh Pi session run once from the command line, with no skills, prompt templates or other extensions loaded besides pi-subagents and the model provider. Each session worked on its own copy of a small JavaScript project with 43 source files and 4 test files. Half of the sessions had the block in the project's `AGENTS.md`; the other half had no `AGENTS.md`. The first request of every session was checked: the block reached the model in each session that had it and in none of the others.

Four prompts were each run twice with the block and twice without, on Claude Opus 5.5 (high thinking) and on Claude Sonnet 5, 32 sessions in all:

1. A broad question: "Where are discount codes handled in this repo? List every caller of applyDiscount." The function has six callers in six files.
2. A larger change: "Make formatPrice in src/money/format.js take the currency code as a required second argument instead of always using USD, and update every caller to pass the currency of the order, cart or product it formats. Keep the tests passing." The change touches seven files.
3. A quick lookup: "What is DEFAULT_PAGE_SIZE set to in src/config.js?"
4. A one-line fix: "clampQuantity in src/cart/quantity.js lets quantities above MAX_QUANTITY through. Fix it."

Half of the runs with the block used an earlier wording of it, which gave the same counts.

## Which runs delegated

| Prompt | Model | With the block | Without |
|---|---|---|---|
| Broad question | Opus | 2 of 2, to a `scout` | 0 of 2 |
| Broad question | Sonnet | 2 of 2, to a `scout` | 0 of 2 |
| Seven-file change | Opus | 2 of 2, to a `worker` | 0 of 2 |
| Seven-file change | Sonnet | 0 of 2 | 0 of 2 |
| Quick lookup | Opus | 0 of 2 | 0 of 2 |
| Quick lookup | Sonnet | 0 of 2 | 0 of 2 |
| One-line fix | Opus | 0 of 2 | 0 of 2 |
| One-line fix | Sonnet | 0 of 2 | 0 of 2 |

Every session gave a correct answer or a working change, with or without the block.

## What it saved

"Context" below is the number of tokens in the parent's last request to the model, cached tokens included.

| Seven-file change on Opus | With the block | Without |
|---|---|---|
| Parent context at the end | about 11,200 | about 15,500 |
| Tokens the parent sent over the whole run | about 61,000 | about 81,000 |
| Files the parent read | 0 or 1 before starting the worker, a few afterwards to check its work | 15 and 19 |
| Tokens the worker used | about 132,000 | none |

The broad question is different. In a project this small one search answers it, so the parent finds all six callers cheaply on its own. With the block, the parent's context was about the same or larger than without it (Opus about 8,200 against 9,500 on average, Sonnet about 7,500 against 4,500), and each `scout` used another 35,000 to 47,000 tokens. Handing a search to a `scout` keeps the parent's context small only when the search itself would be large.

## Sonnet and the larger change

In both Sonnet runs with the block, the session wrote that it would hand the change to a worker ("Per AGENTS.md, delegating to a worker for >3 files."), then read the files and made the change itself. The wording "decide whether to delegate before you read any code" did not change that. The block is an instruction, not a restriction: the session keeps its own file tools and can ignore it.

## Limits

Two runs per prompt, model and setting; one small project; two Claude models. Measured on 2026-12-06 with Pi 1.7.0 against commit `899986a3`.
