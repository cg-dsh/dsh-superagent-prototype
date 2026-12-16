# 005 Panel

Open **Superagent** in the DeepSeek Harness Web sidebar to supervise the agent. The panel prioritizes work that needs a person, then system health and history. This document builds on [000 Philosophy](000-philosophy.md) through [004 Prompts](004-prompts.md).

## Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now?
2. Is the system healthy and doing the right things?
3. What is the history of one piece of work, from Trigger through Eval to Ticket?

## Tabs

The tabs follow the workflow: **Overview**, **Source**, **Trigger**, **Eval**, **Execution**, and **Settings**. Until repository and account setup succeeds, Overview shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Overview | Tickets needing action, system problems, activity counts for the last 24 hours, and Executor load. Each block links to its detailed page |
| Source | Source state, setup problems and non-zero counts. Filtered Triggers and dropped messages cover the same 24-hour window as Overview |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Eval | Decisions with their reason and matched rules |
| Execution | Executor state, Pause processing, and Tickets filtered by Open, Pending, Working, Waiting for a Trigger or Ended. Ticket details show actions, authorization, waiting Inputs, Subscriptions and Assignments. A card's metadata row groups its compact badges by repository: a left-hand `owner/name` label once per repository (in first-appearance order, including the deployment's primary), then one badge per linked GitHub Issue or PR showing only type icon, number, derived status label, for a PR its CI chip, and the external-link icon. Badges wrap within a group and stay one line each; hovering a badge keeps all its raw facts (state, Issue status and category, project column, applied CI, parent issue, auto-merge and other internal notes) in the tooltip, so internal notes are never separate visible chips. The Ticket title wraps onto multiple lines instead of truncating with an ellipsis. A PR cross-referenced from the timeline of an Issue linked to the Ticket is attached to the Ticket as a context Thread, so it appears as its own badge under its repository group with its state. The header shows the executor slots in use as Executing against the limit. A Ticket card holding a worker slot reads **Working** and sits under Working, never under Pending (the person stages: Awaiting review, Awaiting answer, Blocked, Failed); a Ticket queued for a slot reads **Queued**, with a hover hint that it waits for a free executor slot, and also sits under Working. Pending holds only Tickets waiting on a person, and a released slot returns its card to that waiting label on the next read |
| Settings | Sources, Eval, Execution, Prompts and Deployment. Each group includes its save history |

### Ticket card badges

The metadata row of a Ticket card has one badge per linked GitHub Issue or PR. Each badge shows the type icon, the number, and a derived status label in one of five colours (or the neutral fallback when the state maps to none of them):

| Label | Light background / text | Dark background / text | Derivation |
| --- | --- | --- | --- |
| In progress (进行中) | `#E0F2FE` / `#075985` | `#1C3045` / `#91C6FF` | PR default; Issue status name or project column `In progress` |
| Awaiting review (待评审) | `#FAE8FF` / `#86198F` | `#3B2D19` / `#F4BE65` | PR while the Ticket waits for review; Issue status name `In review` |
| More info needed (需要更多信息) | `#FEF3C7` / `#92400E` | `#41232B` / `#FFA3B3` | a PR's Ticket waiting on a person's question, blocked or answer |
| Testing (测试中) | `#374151` / `#FFFFFF` | `#302440` / `#D6ADFF` | a PR or Issue whose project column is the test column |
| Done (完成) | `#DCFCE7` / `#166534` | `#1D3427` / `#90D5AB` | PR's own `state` merged/closed (wins over the Ticket stage); otherwise ended Ticket without a PR state; closed Issue or status category `completed`; Issue status name or project column Done/completed/closed |
| neutral (muted) | `#F3F4F6` / `#4B5563` | `#2B2F36` / `#B8C0CC` | any other state, or no information (the badge then shows only the number) |

A PR's CI chip is independent of the status label: `CI passed` (light green `#DCFCE7` / `#166534`, dark `#1D3427` / `#90D5AB`), `CI running N` (light amber `#FEF3C7` / `#92400E`, dark `#3B2D19` / `#F4BE65`) and `CI failed N` (light red `#FEE2E2` / `#991B1B`, dark `#3B1D1D` / `#FF9B9B`). Dark variants apply under the DSH theme attribute `body[data-ds-dark-theme]` (the theme presenter sets it when the UI resolves to dark), overriding the light inline/class colours with `!important`; light values are unchanged. Each repository appears once as a group label with its badges; no badge repeats the repository text. Hovering any badge shows the raw facts it derives from; `Parent issue` and similar internal facts stay in that tooltip (or on the Thread page), never as visible badge text.

Every GitHub Issue read by the Source records on its Thread `state` (`open`/`closed`), and when the payload carries a planning status, `issueStatus` (`Issue: Done`) and `issueStatusCategory` (`completed`, `started`, ...). That happens on thread metadata reads during the sweep, notification intake, the Issue-state poll and Issue stream reads. A followed PR read records its `state` (`open`/`closed`/`merged`) on thread sweeps, notification intake, the PR stream and observe; a PR's own `state` is authoritative for its badge, so a merged PR shows Done even when the Ticket awaits review.

When a PR binds and at accept, each covered Issue and each other followed PR is read once (`GET issues/<n>` / `GET pulls/<n>`) so badges get their real state/status immediately. A durable KV marker (`github-issue-facts:<issue thread>`, `github-pull-facts:<pr thread>`) and an existing `state` fact guard the read; the marker is set after the attempt whatever its outcome, so it is one read per Thread rather than per poll. The sweep backfill still keeps facts current on later reads; no extra polling burst is added.

### Reading individual records

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**.

A Ticket still holding a worker slot — its turn runs, its shell jobs or subagents run after that turn, or its start is reserved — is shown as **Working** even when its domain stage would wait for a person. It appears under Working rather than in Pending, which holds only the person stages, and falls back to its waiting label once the slot is released. A Ticket with a pending Assignment is **Queued**, with a hover hint that it waits for a free executor slot, and is also listed under Working rather than Pending.

## Settings groups

- **Sources:** one card per Source with its switch, fields and verified account facts. GitHub also offers receive-all switches for new Issues, pull requests, comments and default-branch CI. Polling and read limits are under Advanced.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. Each Source tab contains its allowed list, membership sync, admission table and bot list. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode, timeout and assessment model.
- **Execution:** worker model, concurrency, directory root, prepare command and blocked commands. Clicking an available variable inserts it into the prepare command.
- **Prompts:** **Edit** changes team sections, built-in parts and skills. **Full prompt** shows the assembled text and compares it with saved text or defaults. **History** lists versions. Edited built-in parts are marked changed and can be reset; templates list their required placeholders.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link, such as a GitHub comment URL. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Threads by references such as `#12` or a GitHub URL, and Tickets by title or a matching Thread.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** Source state belongs in Source; Threads and Triggers in Trigger; Decisions in Eval; Tickets in Execution. Settings are grouped by the concept they configure. Overview summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.
