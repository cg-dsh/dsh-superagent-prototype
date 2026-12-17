# Watching more than one repository

Decision: **one GitHub source, several repositories** (option B), because the agent account and the workflow are shared.

- `Catglobe/Catglobe` is the **primary** repository: its thread ids stay bare (`github:14`), so every stored Thread,
  subscription, KV cursor and link keeps its meaning.
- Every other repository is qualified (`github:Catglobe/SlackIntegration#14`), and a bare id always means the primary.
- **Policy is shared**: the admission table, allowed senders and accept mode come from the one source, so a second
  repository inherits Catglobe's rules. Revisit only if a repository needs a different trust boundary.
- **The clone is lazy and lives in `prepare`** (option A): the first Ticket in a repository clones it, under a lock.

## Landed

- `src/sources/github-thread.ts` — `githubThreadId`, `githubThreadKey`, `threadNumber`, `threadRepository`,
  `sameRepository`, `branchCiThreadId`, `pullNumberFromThread`; 7 tests.
- `repositories: string[]` in `GithubAccountsSchema`. `resolveDeployment` probes every repository for read and push
  access, canonicalises its name and lists it once; setup no longer refuses a non-empty list. `Deployment.repositories`
  holds the primary first.
- `Commands.for(repository)` resolves every path under that repository, and `SourceContext.scope(repository)` builds the
  context of one repository from the factory that owns the command layer. The primary repository's scoped context keeps
  the very commands the source was given, so one repository reads exactly what it read before.
- **The watched-repository list is discovery scope only**: it governs notifications and repository-wide streams that discover new work. A PR or Issue explicitly connected to a Ticket is tracked the same way in any repository the agent account can read, watched or not; the watch list never makes a third-party or follow-up reference invisible.
- **One notification read per round**: `pollNotifications` reads the account's notifications once through
  `Commands.account`, dispatches each by `notification.repository.full_name`, keys retries by thread id, and skips a
  notification only when its repository is neither watched nor its Thread tracked (a subscribed/context Thread of a
  Ticket, open or ended). A tracked Thread in an unwatched repository is processed per-Thread (its PR/Issue, comments and
  reviews, creating its Trigger), with no repository-wide discovery. Threads stay tracked while a Ticket still has a
  subscription or context link to them; after the existing two-week poll horizon, ordinary notifications still arrive.
- **Everything repository-scoped runs per repository**, inside the one round loop: observed streams, default-branch CI,
  the PRs of open Tickets with their checks, the comment sweep and subscribed Threads. Stream cursors, the default-branch
  CI baseline, per-PR CI state and the sweep time are stored per repository; the primary keeps its existing keys. The
  round's scope set is the watched repositories plus the repositories of tracked Threads (followed PRs, covered Issues,
  context Issues and any Thread subscribed to an open Ticket); an unwatched repository reached this way is polled
  per-Thread only — `pollTicketPulls` (on the Ticket's reconciliation ladder, with its existing conditional ETag reads),
  `pollRequesterClosed` for its tracked channel Issues and `pollThreads` restricted to the tracked Thread keys, with no
  `scanIssueRelations`. `pollRepository` (streams and default-branch CI) and `pollNotifications` run only for watched
  repositories, so an unwatched repository never gets repository-wide discovery.
- **The Executor report accepts explicit PR and Issue references**: `orchestrator_report` takes `pr_url` (a full GitHub
  PR URL) and/or `pr_repository` with `pr_number`; the PR is read directly in that repository, bound as the Ticket's own
  follow (`github:<owner/name>#<n>`) with its state recorded, and run through the normal approval/merge/board/relationship/CI
  flows. It also takes `issues`: full GitHub Issue URLs or `owner/name#n` strings for every Issue the worker created or
  wants tracked. Each becomes a context Thread of the Ticket via `followForContext`, patched with
  `isPr: false`, number/title/URL and read once for `state`/`issueStatus`/`issueStatusCategory` through the existing
  `github-issue-facts:<thread>` guard (so it shows on the Ticket's badge threads and is polled per-Thread, watched or
  not). Malformed or unlocatable references fail the report with a clear message; a `ready` report naming a PR that
  cannot be located or bound never silently completes the Ticket. `orchestrator_thread_follow` accepts the same GitHub
  URLs or `owner/name#n` for any repository.
- **Trigger ids and thread ids follow the repository**: the four trigger builders and `branchCiTrigger` take the thread id;
  a Trigger from another repository addresses `github:owner/name#n`, and `bindThread`/`threadClosed` use that same id.
- **Per-Ticket `DSH_SUPERAGENT_GITHUB_REPOSITORY`** comes from the Ticket's own thread, so prepare clones and checks out
  the repository the work belongs to; a Ticket that did not start on GitHub uses the primary.
- **A Ticket's PR may be in any watched repository**: `observePull` and `claimPull` bind an agent PR by the Ticket name in
  the branch without requiring the Ticket's Issue repository, and the bound Thread carries the PR's repository. The
  Executor's report locates the PR across the watched repositories. PR-side reads and writes (polling, checks, approvals,
  merges) use the PR's repository; Issue-side board moves, Issue status and sub-issues use the Issue's repository.
- The panel edits the further repositories as a textarea, one `owner/name` per line.
- **Every read resolves the repository from the thread id it is given**: the Eval's thread window and repository-file reads
  (`githubThreadContext`, `admissionContext`), a worker's `github/…` originals, pull-request reads and claims, and branch
  and CI checks all scope their commands to `threadRepository(thread, primary)`. A qualified id never falls back to the
  primary, where it would otherwise load the same-numbered Issue or PR of another repository.
- **Per-Ticket reconciliation follows an idle ladder**, described below: notifications still poll every round, while a
  Ticket's pull requests, checks and Issue state are read only when the interval its own idle time earns has passed.
- **A conversation that is gone settles**: a reply GitHub answers 404 or 410 for is dropped instead of retried, and a
  subscribed Thread whose Issue or PR GitHub no longer has is stated once and left out of later sweeps.
- **Issue status and project moves follow each Issue's own thread**: accepting a Ticket from an Issue states it
  `In progress` from the Ticket's origin thread, and a merged pull request's Issues move in the repository each channel
  thread names, with the facts on the pull request's Thread. The project GraphQL query carries that repository as its
  `owner`/`name` variables, and the status `PATCH` resolves under it. A 404 or 410 settles as a neutral fact instead of a
  problem.
- **A human approval moves the board too**: an `APPROVED` review by someone other than the agent on a pull request a
  Ticket follows moves every Issue that Ticket covers — its followed Issue Threads as well as its Channel Issues,
  deduplicated and each in the repository its own Thread names — with the facts on the pull request's Thread. A
  `github-approval:<thread>:<review id>` marker makes each review act once, and a later merge is idempotent.
- **A bound pull request links the Issues it covers as sub-issues**: GitHub refuses PR↔Issue relationships, so the
  Ticket's own Issue becomes the parent of every other covered Issue in the same repository, marked once per pair by
  `github-subissue:<parent thread>:<child number>`. An Issue that already has a parent is left alone.
- **An Issue timeline links cross-referenced Issues and attaches cross-referenced PRs**: Issue Threads the Source
  polls are scanned once each (`github-subissue-scan:<issue thread>`, at most three a round); a cross-referenced Issue
  becomes the parent, and a PR-only cross-reference falls back to that PR's Ticket Issue when one is known, otherwise
  nothing is linked. A cross-referenced PR in any watched repository is also attached as a context Thread to every
  open Ticket linked to that Issue Thread (its channels, follows, context links or subscriptions), through
  `followForContext`, with the qualified PR thread and its `state` read once through the `github-pull-facts` guard; the
  Ticket still follows only its own PR threads. That context-PR propagation has its own marker
  `github-context-pr-scan:<issue thread>` and runs when it is unset even if the sub-issue scan already ran; the timeline
  is read once when either scan is due, within the same three-per-round budget and newest-first order.
## The layer beneath: every read is scoped to one repository

`Commands.api(path, ...)` resolves the path under `repos/<commands.repository>/`, and every repository-scoped GitHub read
and write goes through it. A scoped `Commands` therefore carries one repository — `commands.for(repository)` — and every
caller that can touch more than the primary uses the scoped one. A read that silently goes to the wrong repository either
finds nothing or finds a same-numbered Issue that belongs to someone else.

The notifications list is the exception: it belongs to the account, not a repository, so `Commands.account` calls it
without a repository prefix.

## The scoped context must be injected, not built inside the poller

Attempting the per-repository loop from inside the poller failed on the source's own tests, and the failure is
informative: a scoped `Commands` constructed by the source (`ctx.commands.for(repository)`) is not the command layer the
tests replace, so one test ended up executing the fixture's `/bin/false` CLI for real ("false exited with code 1"). The
same applies to the context: fixtures build one directly, so a context manufactured inside the poller bypasses whatever
those fixtures provide.

So the factory that builds the source context, not the poller, owns the scoping: `sourceContextOf` supplies a
`scope(repository): SourceContext` whose `commands` and `repository` come from it, and a fixture may supply its own
`scope` (or omit it, and the poller falls back to the context it was given). The poller only calls
`ctx.scope?.(repository)`.

## One notification read, per-repository watchers for the rest

The notifications list is account-wide and cannot be filtered to a repository, so it is read **once** per round by a
single loop; each notification is dispatched to the context of its own repository (`notification.repository.full_name`),
either watched or a repository of a Thread explicitly tracked by a Ticket. Untracked repositories are skipped.
Everything repository-scoped — pull requests and their checks, Issue state, the comment sweep, the observed streams —
runs through scoped commands for the watched repositories and, for an unwatched repository reached by tracked Threads,
only those Threads; the observed streams and default-branch CI run only for watched repositories.

That keeps the call volume at one notification read plus the repo-scoped work, and still gives each repository an
independent view of what it owes.

## Where each repository comes from

| what | where the repository comes from |
|---|---|
| `pollThread(ctx, round, thread)` | `threadRepository(thread.ref.id, primary)`, filtered to the scoped context's repository |
| `intakeComments(ctx, ref, since, round)` | `ref.thread`, carried on `PullRef` |
| `nameThread(ctx, number, title)` | the scoped context's repository |
| `pollChecks(ctx, round, number, pr)` | the scoped context's repository; the PR was read through it |
| `failed(ctx, round, thread, error)` | the thread id, which names the repository |
| notification reads | `notification.repository.full_name` |
| Ticket pull requests (`pullRefsOf`, `pollTicketPulls`) | each followed PR thread's own repository, read through that repository's scoped context; tracked Threads in unwatched repositories are polled per-Thread on the reconciliation ladder |
| Executor report PR/Issue references (`pr_url`, `pr_repository`+`pr_number`, `issues`) | the explicitly named repository, read directly through its scoped context, watched or not |
| bind an agent PR (`observePull`, `claimPull`) | the PR's repository, by the Ticket name in the branch, whatever repository the Ticket's Issue lives in |
| the Execution environment | the Ticket's originating thread |
| accept-time Issue status and project move (`acceptedTask`) | the Issue of the Ticket's origin Trigger, through `issueTarget` |
| merge-time project move and Issue status (`moveToStatus`) | each Issue's channel thread, with the facts on the pull request's thread |
| approval-time project move and Issue status (`approvePull`) | each covered Issue's own thread, with the facts on the pull request's thread |
| PR sub-issue link (`relatePull`) | the Ticket's Issue repository: the Ticket's Issue is the parent of its covered Issues in that repository |
| Issue timeline links (`scanIssueRelations`) | the Issue thread's own repository for sub-issues; cross-referenced PRs keep their own repository when attached as context to the Tickets linked to that Issue Thread |

## Per-Ticket reconciliation: the ladder

Notifications stay the fast path: they are read every round. The reconciliation behind them — a Ticket's pull requests
with their CI, and the Issue state that can withdraw it — follows an idle ladder instead of the poll interval, so a Ticket
being worked on is reconciled every round and one left hanging costs no GitHub read until it is due.

| Idle since the Ticket's last activity | Reconcile every |
|---|---|
| up to 5 min | round (the configured `pollSeconds`, 60 s) |
| 5-15 min | 2 min |
| 15-60 min | 5 min |
| 1-4 h | 15 min |
| 4-12 h | 30 min |
| over 12 h | 60 min (cap) |

`reconcileInterval(idleMs)` in `src/sources/github-reconcile.ts` is that table, pure and unit-tested; each bucket begins at
its `>=` boundary, so exactly five minutes idle already earns the 2-minute interval. A Ticket with no schedule reconciles
on first sight. Activity resets the ladder to the top bucket: every Ticket the local change feed reports
(`SourceContext.tickets.changed`, a SQLite read with no GitHub call) and every reconciliation that observes a change (PR
state, head sha, checks fingerprint or Issue state). Activity only stamps the Ticket; it never adds a read of its own, and
the due set is frozen before a round's reads. A failed reconciliation does not record its run, so the next round retries it.

The change cursor and each Ticket's `{ at, activeAt, fingerprint }` live in KV (`github-changes`,
`github-reconcile:<ticket id>`), and no existing key changes shape. A round's GitHub reads are therefore the notifications
read, the repository streams, and one reconciliation per due Ticket: its pull requests, their checks and statuses, and the
Issue it started from. With the conditional reads, an unchanged due reconciliation answers 304 and costs no rate limit.

## Conditional reads: an unchanged resource costs no quota

GitHub does not charge a conditional request that answers `304 Not Modified`. Each per-Ticket read keeps the validator it
last saw and sends it back with `If-None-Match` (or `If-Modified-Since` when only a modification time was given), so a
reconciliation that comes due by the ladder reuses the pull request, its checks and its Issue state it already had when
nothing changed. `Commands.apiConditional` and `Commands.textConditional` parse the `--include` status line and the `ETag`
and `Last-Modified` headers and answer either the body with its validator or "not modified"; a kept body that is missing
or no longer validates falls back to a full read, and a 403 rate limit is still an error, so the Source pauses its ten
minutes as before.

The kept bodies live under `github-conditional:<resource>:<thread id>` (`pull`, `check-runs`, `statuses`, `issue`), so the
primary repository's keys keep their shapes and another repository's records are named by its qualified thread id. A list
GitHub answers with a next page is read in full and not kept, because an ETag describes only the page it came from. A
reconciliation that answers 304 therefore costs no charged GitHub call at all; only a change costs that Ticket's reads.

## When a conversation is gone

GitHub answers 404 for an Issue that is missing, and 410 for one it deleted. A transferred Issue appears under its new
repository, while the old issue and its comments answer 404. A reply that fails that way settles its receipt `dropped`
(`channelGone`) instead of retrying forever, so it stops waiting and the `reply` health clears. The same answers stop the
poll sweep from re-reading a subscribed Thread whose Issue or PR is gone: it records the fact on the Thread once, names it
in that round as deleted on GitHub, and leaves it out of later sweeps. A notification still reads the thread when one
arrives, so a message there is not lost.

`delivery` (an Input into a worker's Session), `notice` and `relay` (the main Session), `launch`, `cleanup` and
`assessment` address local Sessions or a Ticket rather than a remote conversation, so a "gone" target has no meaning for
them; their failures keep retrying with backoff and are surfaced where they apply.

## The prepare command

Apply this in the Execution settings; it clones each repository on first use under a lock, then adds the Ticket's
worktree from the pull request's head.

```sh
set -e
slug=$(printf %s "$DSH_SUPERAGENT_GITHUB_REPOSITORY" | tr '[:upper:]/' '[:lower:]-')
clone="$HOME/src/$slug"
mkdir -p "$HOME/src"
exec 9>"$HOME/src/.$slug.lock"
flock -w 540 9                                  # under PREPARE_TIMEOUT_MS, serialised per repository
if [ ! -d "$clone/.git" ]; then
  tmp="$HOME/src/.$slug.partial.$$"
  rm -rf "$tmp"
  GIT_TERMINAL_PROMPT=0 git clone --quiet "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "$tmp"
  mv "$tmp" "$clone"
fi
GIT_TERMINAL_PROMPT=0 git -C "$clone" fetch --no-tags \
  "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" \
  "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
git -C "$clone" worktree add -B "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" \
  "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
```

`worktree add` creates `$DSH_SUPERAGENT_DIR` last, so a failed prepare never leaves a directory that the executor would
mistake for a prepared workspace.

## Orchestrator context

The orchestrator's history is replaced at the delivery gate by one of two rules, at most once per model request: the hard limit at 300,000 measured tokens, and a cold idle session — idle 30 minutes since its last request and measuring at least 80,000 tokens — because the prompt cache is cold anyway and staying under about 100k keeps later requests in the cheaper context tier. Below 80k a handover would cost more than it saves. [007 Architecture](007-architecture.md) has the exact constants and the usage-seq comparison that prevents a second replacement in one pause.

## Verification

Add `Catglobe/SlackIntegration` to the list and check, in order: setup accepts it (access probed), a mention there
creates a Trigger and a Ticket, its first Ticket clones `~/src/slackintegration` under the lock, its PR binds to the
Ticket (`agent/<name>` in that repository), CI on its PR reaches the Ticket, and the Ticket's end cleans its worktree.
Alongside it, Catglobe's bare `github:14` threads and their cursors must keep working untouched.
