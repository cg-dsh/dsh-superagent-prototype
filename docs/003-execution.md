# 003 Execution

This document follows an accepted Ticket through execution, delivery and recovery. It builds on [001 Domain model](001-domain.md) and [002 Authorization](002-authorization.md).

## Ticket stages

Each open Ticket has one stage, determined by what it is waiting for. Read the table from top to bottom; the first matching row wins.

| Stage | Condition | Panel label |
| --- | --- | --- |
| person / delivery | Delivering an Input to the Executor Session failed; it is retried after 2 seconds, then after a delay that doubles up to a minute, and a success, a new Assignment or the Ticket's end clears it | Input undelivered |
| person / answer | It has an Attention | Awaiting answer |
| working / queued | No Assignment, or a pending one, even when an earlier Report was `ready`: it waits for an executor slot, not a person | Queued |
| person / review | The latest Report is `ready`; or the latest Report is `waiting` or the Assignment ended, and the Ticket opened a Thread such as its pull request that is still open | Awaiting review |
| person / blocked, failed | The latest Report is `blocked` or `failed`, and no person's message reached the Ticket since | Blocked · Failed |
| idle | The latest Report is `waiting` or the Assignment ended, and the Ticket opened no Thread that is still open | Waiting for a Trigger |
| working | Everything else | Working |

A `person` stage means the Ticket cannot continue without human input. A new human message releases a `blocked` or `failed` Ticket to its Executor, so it moves to the next matching stage, usually `working`. A pending Assignment is queued for an executor slot even when an earlier Report was `ready`; only a failed delivery or an open question above it still needs a person.

The panel renders the first matching row as its card label, except that a Ticket holding a worker slot always reads **Working** and sits under that filter, and a queued Ticket reads **Queued** with a hint that it waits for a free executor slot. The panel's **Pending** filter therefore contains only `person` stages.

An `idle` Ticket has finished its turn without an outstanding question. A Trigger on a subscribed Thread can continue it.

## The Executor

Each Ticket gets an Executor Session named `worker-<ticket id>` and a directory named after the Ticket's short name. Directories are created under the configured execution root, which defaults to `<stateDir>/work`.

Executor Sessions run commands without approval as the operator's OS user. Their `dsh-superagent-worker` preset contains the tools needed for work and moves foreground shell commands to background jobs after 5 seconds. This lets a worker receive new messages at the next step instead of waiting for a long command to finish.

The orchestrator Session is pinned through DSH's optional `workspaceRegistry.pinSession` when created/bound, so it sorts first inside its own workspace group's session list exactly as DSH's own manual Pin action does; worker Sessions are not pinned (finished tickets do not fill the pinned area, though the operator may pin one manually). A pin does not put the workspace above other workspaces: workspace order is the registry's durable order, movable by drag-reorder (`WorkspaceRegistry.insertBefore`), since DSH has no workspace-level pin action. Separately, the superagent workspace (the workspace whose `sessionIds` contain the orchestrator master id) is moved back to the top with `workspaceRegistry.insertBefore(superagentId, firstId)` at startup and whenever the workspace list gains a new workspace id (new workspaces are prepended by DSH; this runs after our own workspace create, at session binds, and on a 60-second check for workspaces created by DSH's UI). A manual reorder with no new workspace is respected, and this code never unpins or reorders the operator's own pins. The main Session uses `dsh-superagent-router`, with the same 5-second shell and job-wait limits and a smaller tool set for routing. Sessions retain the preset selected at creation. Worker subagents use DeepSeek Harness's `standard` preset. GitHub observes each pull request's checks and sends the Ticket a new Input when they change, including when they finish or fail, so a worker should push and end its turn. When it must know the result before acting, it runs `dsh-ci` once as a background job and ends the turn too: the job's completion message is its report. The no-wait guard refuses only waiting, differently by role. The main Session keeps its full guard: any bash/pwsh command invoking `sleep`/`Start-Sleep` at a command position (also with `run_in_background: true`), shell `timeoutMs` above 30 seconds, a `job_output` wait above 5 seconds (or without a timeout under standard's 30-second default), and repeated polls of the same still-running job are refused. Executor sessions and worker subagents — where long builds, tests, scripts and servers are work, not waiting — allow any shell `timeoutMs`, do not require a timeout, and allow foreground/background builds, tests and local service start scripts (`sleep 3; docker run …`, `until curl …; do sleep 1; done`, plain sleeps). They refuse only actual CI waiting: a bash/pwsh command that combines a sleep at a command position with a CI-status probe (`gh pr checks`, `gh run watch`/`view`, `gh pr view … --json checks/reviews`, `gh api …/check-runs`/statuses/reviews, or `dsh-ci`), a `job_output` wait with a timeout over 30 seconds (`wait:true` up to 30 seconds passes), and repeated polls of the same still-running job. After two consecutive waiting refusals in one worker turn the Executor cancels that turn without injecting any user message (so no fresh turn starts), records a `No-wait guard` fact on the Ticket's Threads explaining that the deployment wakes the Ticket when its checks change, and kills and collects only the turn's CI-wait/sleep shell jobs while leaving legitimate builds, tests and service jobs running. The Ticket and Assignment stay open and the turn settles to waiting/idle; a later CI trigger or person starts the next turn. The refusal count resets when the turn ends or the worker reports. A status-only request answered with a `progress` report is treated as no change: the Ticket keeps its prior waiting report and stage instead of flipping to working; `waiting`/`ready` answers are recorded normally, and a real trigger afterwards lets a `progress` report move the Ticket to working again. MCP tools the profile registers (`mcp__<server>__<tool>`) are available to the main Session and to Executors: each allowlist is extended at bind time with every `mcp__*` tool the profile currently provides, and a tool outside that prefix is still filtered as before.

### Background work and worker slots

When a turn ends with shell jobs or subagents still running, the Ticket keeps its worker slot and stays working. It is not reported as waiting, and the main Session receives no waiting report. A completed job or subagent wakes the Executor with its result in the same slot. Once a turn ends with no background work, the Executor reports waiting normally.

After each turn, background work has at most 30 minutes to finish. At that limit, shell jobs are killed and the Ticket is reported waiting. The report includes the Executor's last words and which jobs were killed or subagents remain active. Subagents are allowed to continue. The Executor reads killed-job results on its next turn.

A handoff to a person frees the slot immediately and leaves the Report in effect. This applies after a `ready` Report or a question, unless another Input arrived since, and after any `blocked` or `failed` Report.

At handoff, subagents stop. Shell jobs, such as a server offered for review, may continue until the Assignment ends. They hold no slot and are exempt from the 30-minute limit, including after later turns. Their completion does not wake the Executor; it reads the results on its next turn.

A person can also start a turn by writing directly in the Executor Session. Its background work follows the same rules.

When an Assignment ends, its shell jobs are killed without waking the Session. Its subagents are released, and any completion turns they wake are dropped. The replacement Assignment and its waiting Inputs start after that shutdown finishes.

Stopping or restarting the plugin inside the DeepSeek Harness process uses the same shutdown path. Inputs not yet taken into Session history are retained. Shutdown waits up to 10 seconds for each worker's background work; a process restart ends that work outright. An Assignment interrupted while busy restarts with a recovery note.

Worker subagents, including nested ones, use DeepSeek Harness's `standard` preset with the worker's permissions. They retain only the worker's allowed work tools, and lose those tools when the Ticket ends. Under `standard`, a shell command moves to the background after 60 seconds. A subagent's jobs are killed when it ends.

### Preparing a Ticket directory

Before the first Assignment, if the Ticket directory does not exist, the prepare command runs once with `sh` in the execution root. It has ten minutes to finish. Without a prepare command, the worker starts in an empty directory.

A failed command fails the Ticket and records its output. A retry or a person's message on one of the Ticket's Threads tries preparation again. A typical command uses `git worktree` to create a checkout. A pull request belongs to the Ticket when its branch's last path segment matches the Ticket's short name.

### Concurrency

A Ticket holds a worker slot from the start of a launch, including preparation, or from the delivery that wakes its idle Executor. It also holds the slot throughout an active turn.

The configured concurrency limit applies to these slots, with one extra slot for a person's message or a status request. Such a wake can use the extra slot when normal slots are full, and takes the next free slot before a new launch. New work therefore cannot prevent a person from continuing an existing Ticket.

Other Inputs, such as CI results, wait for a normal slot. A launch waits in `working / queued` until a slot is free. Launches run concurrently, so a slow prepare command delays only its own Ticket.

### Execution variables

The prepare command and Executor instructions receive the same execution variables. The command reads environment variables; the Executor reads their values and descriptions in its prompt. None contains credentials.

| Variable | Registered by | Value |
| --- | --- | --- |
| `DSH_SUPERAGENT_DIR`, `DSH_SUPERAGENT_NAME`, `DSH_SUPERAGENT_TICKET` | Executor | The Ticket's directory, short name and id |
| `DSH_SUPERAGENT_BLOCKED_COMMANDS` | Executor | Commands the Executor may not run |
| `DSH_SUPERAGENT_GITHUB_REPOSITORY` | GitHub | The repository of the Ticket's own thread, `owner/name`; the primary repository when the Ticket did not start on GitHub |
| `DSH_SUPERAGENT_GITHUB_ACCOUNT`, `DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL` | GitHub | The agent account and its commit email |
| `DSH_SUPERAGENT_GITHUB_NUMBER`, `DSH_SUPERAGENT_GITHUB_PR_HEAD` | GitHub | The Issue or pull request that started the Ticket, and its head ref when it is a pull request |
| `DSH_SUPERAGENT_FEISHU_BOT`, `DSH_SUPERAGENT_FEISHU_CHAT` | Feishu | The bot, and the chat that started the Ticket |

Ticket-specific values come from its directory and originating Trigger. Other values come from the current deployment settings. Only the panel can change execution environment settings; text sent to the main Session cannot change the configured shell command.

Workers reach GitHub through the agent account's `gh` and Feishu through the bot's `lark-cli`. Blocked commands fail when invoked by name.

These wrappers and directories establish defaults, not a security boundary. A worker can still execute a program by absolute path.

## Merging

Auto-merge is governed by the **Delivery requirements** prompt. The host has no merge-specific decision logic.

By default, the Executor never enables auto-merge as the agent account: GitHub attributes the merge to whoever enabled it. Delivery requirements must name another account's CLI for merging. Without one, people merge the pull request.

The default instructions allow auto-merge only for a pull request opened for the Ticket, when it is ready, the required approvals cover the head commit, and additions plus deletions total fewer than 200 lines. Before pushing another revision, the Executor withdraws auto-merge.

Reviews without a body, such as approvals, also arrive as Triggers and can wake an Executor waiting for review. These instructions govern the agent, not GitHub's merge rules. To enforce approvals, require them in branch protection and dismiss stale approvals. Omit the merge CLI or remove the auto-merge paragraph to require manual merging.

## Issue status and the project board

GitHub's Issue status (its planning status) is independent of a Projects (v2) column, and the two lists cannot be synced, so the GitHub Source moves both. Accepting a Ticket from an Issue sets that Issue's status to `In progress` (id 4) and moves its project item to the column the `projectStatusInProgress` setting names (default `In Progress`; empty skips the board move). When a merged pull request's Issues move to the test column of `projectStatus`, their status becomes `In review` (id 8).

A human's approval of a pull request moves the Issues its Tickets cover to the test column of `projectStatus` and sets them `In review` without waiting for the merge: every Issue Thread those open Tickets follow (not `ci:` threads and not the PR itself), plus the Issues their Channels name, deduplicated and each handled in the repository its own Thread names. Only an `APPROVED` review by a person other than the agent acts — a bot's review, the agent's own review, `COMMENTED` and `CHANGES_REQUESTED` do nothing — and a durable marker per PR thread and review id makes each review act once, so the notification lag window cannot move the board twice. A later merge repeats the same column and status without duplicating facts.

The planning statuses are the same in every repository and their ids are stable, so the Source carries them as a constant table instead of reading each repository's list. Every Issue moves in the repository its own thread names, never the primary repository by substitution: the accept write derives its repository from the Ticket's origin thread, and the merge write from each Issue's channel thread, while its facts go on the pull request's Thread.

Finished places are never moved backwards: an Issue whose board column means done, passed, closed or released — or whose own status category is completed or not planned, or whose state is closed — is left where it is by a merge or an approval, with a neutral `Project: already <column>` or `Issue: already <name>` fact, because finished work must not return to testing.

The watched-repository list is **discovery scope only**: it governs which repositories' notifications and streams open new work. A pull request or Issue explicitly connected to a Ticket is tracked the same way in any repository the agent account can read, watched or not. A Ticket's pull request may therefore be opened in any repository, not only the repository of its Issue: the branch's last path segment names the Ticket, so the PR binds there and its Thread carries the PR's repository. Pull-request operations — reading the PR, its checks, approvals and merges — use the PR's repository; Issue operations — the Ticket's Issue, board move, Issue status and sub-issue links — use the Issue's repository. GitHub refuses pull request↔Issue relationships (`Source issue may only be an issue`), so a pull request never appears in the Relationships panel. Instead, when a PR binds, the Ticket's own Issue becomes the parent and every other Issue the PR covers in that Issue's repository — its followed Issue Threads and Channel Issues, the PR excluded and `ci:` excluded — is linked under it as a sub-issue. An Issue that already has a parent is never touched or reparented; a parent/child pair GitHub already records is left alone, which is the extension point for a later "set as parent" rule. The pair marker `github-subissue:<parent thread>:<child number>` makes it once; facts on the child's Thread use the `Parent issue` label: nothing on success, `Not found on GitHub` for a gone child (neutral), `Not applicable` for a 422 (neutral), and `failed: …` with `problem: true` only for a retryable error.

The Executor's `orchestrator_report` accepts explicit references: `pr_url` (a full GitHub pull request URL) and/or `pr_repository` with `pr_number`, and `issues` — a list of full GitHub Issue URLs and/or `owner/name#number` strings for every Issue the worker created or wants tracked. Pass the URL of every PR and Issue the worker created; the deployment tracks them wherever they are. The located PR binds as the Ticket's own follow under its qualified thread (`github:<owner/name>#<n>`), records its `state`, and runs the normal approval, merge, board, relationship and CI flows. Each reported Issue becomes a context Thread of the Ticket (through `followForContext`), patched with its number, title, URL and `isPr: false`, and its `state`/`issueStatus`/`issueStatusCategory` are read once through the `github-issue-facts:<thread>` guard. A malformed or unreadable Issue reference, or a PR that cannot be located or bound, fails the report with a clear message telling the worker to pass the URL/repository; the Ticket is not ended and no partial report is recorded. `orchestrator_thread_follow` accepts the same GitHub URLs or `owner/name#number` for any repository.

For an unwatched repository reached through these tracked Threads, the Source polls per-Thread only: the Ticket's PR (`pulls/<n>`, its head's checks/statuses, reviews and state) and the specific tracked Issues (`issues/<n>` and their comments), using the existing per-Ticket reconciliation ladder and conditional ETag caching. Account notifications for a tracked Thread in an unwatched repository are processed per-Thread too (its PR/Issue, comments and reviews, creating the Trigger), while notifications for untracked repositories are skipped. The repository is not added to discovery: no repository streams, default-branch CI, timeline scans, or sweeps of other Threads. The configured watch list alone enables that repository-wide work. A tracked Thread stays tracked while a Ticket has a subscription or context link to it, including an ended Ticket until the existing two-week poll horizon; notifications still arrive after it.

The second source needs no Ticket: for Issue Threads the Source polls, the Issue's own timeline is read. A cross-referenced Issue makes the referencing Issue a child of the referenced Issue; when only a PR is cross-referenced, the parent is that PR's Ticket Issue if one is known, and otherwise the Issue is left alone. The per-thread marker `github-subissue-scan:<issue thread>` makes the scan a one-off; at most three Issue timelines are scanned a round, newest Thread activity first so a fresh Issue is not behind the backfill, an Issue that already has a parent (or a gone timeline) is skipped, and the facts go on the Issue's Thread as above.

The accept write starts after the accept commits. Both writes are best effort and never fail the accept or the merge: a result becomes a fact on the Thread. A failure retrying could fix is marked `problem: true`; a 404 or 410 means the Issue or its project item is gone and settles quietly, reading `Merged` for a merged pull request (or `Not found on GitHub` otherwise).

An earlier build addressed GraphQL at the wrong path, so every project move failed and left `failed: … Not Found (HTTP 404)` project-status facts on Threads. A one-time repair clears exactly those facts when the state directory first opens this version, guarded by a durable KV marker so it runs once; real failures and successful values stay, and a Thread without the fact simply shows no project status until the next move writes one.

## How a Ticket ends

- **Ready without a pull request:** a `ready` Report ends the Ticket as completed. A `ready` Report that names a PR which cannot be located or bound is refused with a clear message to pass `pr_url`/`pr_repository`; it never silently completes the Ticket.
- **Nothing to do:** an Executor that finds no work for a person to act on, such as a request that does not reproduce or is superseded, reports `dropped`. The Ticket ends without a message, unless a matched rule asks for one, and a person's later message on its Threads resumes it.
### Pull requests

A Ticket follows the pull request it started from once its Executor reports it. It also follows each pull request opened from its branch once reported by the Executor or found by the GitHub Source, including an explicitly reported PR in a repository the deployment does not watch. Reopened pull requests are followed again. PRs explicitly reported with `pr_url` or `pr_repository`+`pr_number` are read directly in their repository, not searched only across watched repositories. A report that lists Issues creates context Threads for them on the Ticket, so they appear in its badge threads and are polled per-Thread even in unwatched repositories.

The Ticket is done when none of the pull requests it opened remain open. If it opened none, all pull requests it follows must be closed. It then ends with the outcome of the last relevant close and keeps its Subscriptions, allowing a later human comment to resume it.

A close does not end the Ticket while resumed, retried or recovered work is unfinished. It also waits if the Executor acknowledged or answered a follow-up it owns but has not since made a non-progress Report or ended a turn after reading that message. A later `ready` Report ends the Ticket once the same pull-request completion rule is satisfied.

Chat Channels receive one final notice about the pull-request outcome. GitHub already displays the outcome on the pull request itself. Removing a Ticket's Subscription to a pull request also stops it following that pull request.

"Awaiting review" therefore means a `ready` Report with a pull request.

### Follow-ups and context Threads

The Executor decides human follow-ups on its Ticket's own Threads. It handles in-scope requests and hands back requests beyond its scope or for another Ticket. Once no Executor owns the message, it becomes a candidate for the main Session. The main Session may otherwise act on the follow-up only to stop work at the person's request.

An Input counts as read after the Session takes it into a step and subsequently reports or ends a turn. When a Ticket ends, unread messages that were not acknowledged, answered or handed back return to Eval, as described in [002 Authorization](002-authorization.md). Read messages left without action, such as thanks, do not.

Threads followed only for context still deliver messages, but do not give the Ticket ownership of human follow-ups or resume ended Tickets. Those messages can be assessed independently.

Sources poll subscribed Threads while a live Ticket subscribes, and for two weeks after the later of the last Trigger and the subscribing Tickets' end. Afterwards, messages arrive only through ordinary intake: GitHub notifications or Feishu live events.

## Failure and recovery

### Executor blocked or failed

When an Executor Session reports `blocked` or `failed`, or fails to start or errors, which records `failed`, the Ticket takes no automatic Input.

A passing failure of the model provider or the network, an HTTP 408, 429 or 5xx or a refused, reset or timed-out connection, is tried again first, three times with a growing backoff: a launch runs again, and a worker whose turn failed is told to go on; a failed prepare command is not tried again.

Once failed, CI and bot messages are recorded on it, but they are not delivered and do not wake the Session.

Its tools stay available, so a person can continue in the Session directly.

A launch that failed is not tried again on its own.

A person's message, a later Report that is neither `blocked` nor `failed`, or a retry ends the hold.

It is worked out from the stored Reports and Inputs, so a restart keeps it.
### Retry

Available while an open Ticket is in `person / delivery`, `person / blocked` or `person / failed`: a new Assignment, which starts its worker again and takes the Inputs that wait, is the remedy for each.

Once a person's message reached a blocked or failed Ticket, the Executor has the message, so the Ticket shows as working, or as queued when a failed launch starts again, and offers no retry, unless delivering that message failed.

A retry ends the current Assignment and starts a new one in the same Executor Session, directory, branch and pull request.

The Executor model applies only when a Session is created; an existing Session keeps its model.
### Restart

Running Assignments end with "host restarted" and new ones start with a recovery note that tells the Executor to check its directory, git history and GitHub before repeating any outside action, oldest Ticket first.

Assignments that are waiting, ready, blocked or failed stay as they are, unless an Input reached them after that Report, in which case they start again too.

Sessions, directories, Subscriptions, pending messages and the stored work below survive a restart, and so does the record of which messages each Executor Session took into its history, which a step does once it claimed them and before its model call: a message taken by a turn the restart cut off counts as read once a Report or the end of a turn follows, while one a step claimed but a cancel or error cut off before the history counts as unread.

A retry or a restart gives the new Assignment again the messages delivered to the Assignment it replaces that its Executor Session did not take, which a cancel or a cut-off step may have dropped; a copy still waiting in the Session, kept by a restart or persisted across a crash, is taken out before the new Assignment's first message, so the new delivery is the only copy.
### Stored work

What dsh-superagent does after a decision, such as relaying a candidate, a follow-up or a report to the main Session, launching an Assignment or delivering an Input, is stored first and done afterwards.

A relay or a delivery that fails, such as when its Session cannot be reached, is retried after 2 seconds, then after a delay that doubles up to a minute; a launch that fails fails its Ticket, unless the failure was a passing one, as above.

Each kind of work reports an error among the overview's system problems only after one item failed three times in a row; a failed Input delivery shows on its Ticket instead.

Relays to the main Session keep their order, and so do notices; a failed one holds back the later ones of its kind.
### Source failure

The GitHub Source reads each Issue, pull request and Thread on its own: a failed read keeps its error on its Thread, is read again on the next poll, and counts towards an error of the Source, which it reports after three failed polls in a row by default; any successful poll resets the count.

GitHub answers 404 also when the agent lost access to a private repository, so a 404 is retried.

A notified Issue or pull request whose reads keep failing is dropped a day after its first failed read, and at once when GitHub reports it as deleted; it then no longer fails the poll, its Thread keeps the error, and the Source's state names it.

Its read position stays where it was, so a later notification or a poll of its Thread reads what the failed reads missed.

The Feishu event consumer reports every failure, and polling of subscribed topics keeps each failure on its Thread.

A malformed item in a GitHub list or a Feishu page is skipped, and the Source's state counts it.
### Channel failure

Outgoing messages are stored and sent as stored work, retried with backoff from 5 seconds, doubling up to 300.

A Ticket's messages to one conversation go out in the order they were queued, so its acknowledgement comes before its later answer or result: a message waits while an earlier one of the same Ticket to the same conversation has not gone out, until that one has failed three times in a row and shows as a problem.

Messages of other Tickets, and messages of no Ticket, do not wait for it.

A message with failed attempts is a system problem until it goes out or is withdrawn.

A message is dropped only when its Source no longer listens to the conversation, or when the Source answers that the conversation can never receive it; while its Source is off, it waits.

The Sources answer that for a deleted Issue or a locked conversation on GitHub, and for a recalled message or one Feishu no longer finds on Feishu.

A reply to a review comment that no longer exists goes to the pull request's conversation instead.

A dropped message keeps its record, with when and why it was dropped and the Ticket it was for, so it is never queued again; a dropped acknowledgement reads as dropped, not sent.
### Pause processing

Stops dispatch, new Evals, Eval timeouts, Input delivery and replies; a launch already under way waits until processing resumes.

Sources keep recording Triggers, and a running Executor turn is not interrupted.

A person's message to an ended Ticket waits: the first pass after the pause resumes the Ticket, if its Mandate holds under the Policy then.

An Eval in progress does not expire during a pause; its deadline moves later by the pause's length.
### Invalid configuration

A stored Source configuration that its kind rejects disables that Source instance.
