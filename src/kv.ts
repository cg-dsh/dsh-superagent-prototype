/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { PromptVersion } from './app/prompts.ts'
import type { SettingsVersion } from './app/store.ts'
import type { SettingsSave } from './policy.ts'
import type { Retry } from './sources/github.ts'
import type { ReconcileSchedule } from './sources/github-reconcile.ts'
import type { TicketCursor } from './sources/host.ts'

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the main Session's ID. */
  runtime: { masterId: record<string>('master-id') },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; and per-PR CI fingerprint and revision (`revision`
   * counts reported CI changes so each produces a distinct Trigger ID).
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    /** Position in the local Ticket change feed; reading it costs no GitHub call. */
    changes: record<TicketCursor>('github-changes'),
    cursor: family<string, [thread: string]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    /** The default branch's CI baseline; the primary repository's key stays `github-branch-ci`. */
    branchCi: family<{ branch?: string; failures?: string[]; revision: number }, [repository: string, primary: string]>('github-branch-ci',
      (repository, primary) => repository.trim().toLowerCase() === primary.trim().toLowerCase() ? '' : `:${repository}`),
    /** A pull request's CI baseline, by the pull request's thread id, which names its repository when it is not the primary. */
    ci: family<{ fingerprint: string; revision: number }, [thread: string]>('github-ci:'),
    requesterClosed: family<string, [ticketId: string]>('github-requester-closed:'),
    /**
     * What a read repeated every round last returned, by resource name and thread id (`pull`, `check-runs`, `statuses`,
     * `issue`) together with the validator GitHub gave for it. An unchanged resource answers a conditional read with 304
     * and costs no rate limit, so the kept body is used instead. A thread id names its repository unless it is the
     * primary's, whose ids stay bare.
     */
    conditional: family<{ value: unknown; etag?: string; lastModified?: string }, [resource: string, thread: string]>('github-conditional:'),
    /** A Ticket's reconciliation ladder: when it last ran, when the Ticket was last active, and what it observed. */
    reconcile: family<ReconcileSchedule, [ticketId: string]>('github-reconcile:'),
    /** One marker per review already acted on, keyed by the PR thread and the review id, so a re-read moves the board once. */
    approval: family<true, [thread: string, review: number]>('github-approval:'),
    /** One marker per parent Issue and child Issue already linked as sub-issues, keyed by the parent thread and child number. */
    subIssue: family<true, [thread: string, child: number]>('github-subissue:'),
    /** One marker per Issue thread whose timeline was scanned for cross-referenced Issues and pull requests. */
    subIssueScan: family<true, [thread: string]>('github-subissue-scan:'),
    /** One marker per Issue thread whose cross-referenced PRs were attached as context to its linked Tickets. */
    contextPrScan: family<true, [thread: string]>('github-context-pr-scan:'),
    /** One marker per Issue thread whose covered Issue state/status facts were read at accept or PR bind. */
    issueFacts: family<true, [thread: string]>('github-issue-facts:'),
    /** One marker per PR thread whose covered PR state fact was read at accept or PR bind. */
    pullFacts: family<true, [thread: string]>('github-pull-facts:'),
    /** When the comment sweep last ran; the primary repository keeps the `github-thread-sweep` key. */
    threadSweep: family<string, [repository: string, primary: string]>('github-thread-sweep',
      (repository, primary) => repository.trim().toLowerCase() === primary.trim().toLowerCase() ? '' : `:${repository}`) },
  /** One record per Ticket whose cleanup command ran, so it never runs twice. */
  cleanup: family<string, [ticketId: string]>('cleanup:'),
  /** One-time data repairs run when the Store opens: the version each already ran at, so a later open does not repeat it. */
  maintenance: { staleStatusFacts: record<number>('maintenance-stale-status-facts'),
    /** The abandoned pull-request `Relates to` facts removed by the one-time cleanup. */
    relatesPullFacts: record<number>('maintenance-relates-pull-facts') },
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
}
