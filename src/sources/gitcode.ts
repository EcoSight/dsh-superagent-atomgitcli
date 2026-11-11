/** GitCode source kind definition, repository polling loops, and Cordis plugin entry. */
import { z } from 'zod'
import { GitcodeAccountSchema } from '../deployment.ts'
import { validItems, type Tally } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import { commentTrigger, issueTrigger, pullTrigger, GitcodeCommentSchema, GitcodeIssueSchema, GitcodePullSchema, SOURCE } from './gitcode-trigger.ts'
import type { Thread, Trigger } from '../core/index.ts'
import { health, type Health, type SourceContext } from './host.ts'
import { cursorAt, pollThreads as pollEach, POLL_HORIZON_MS } from './poll.ts'
import type { SourceKind } from './kind.ts'

export const GitcodeConfigSchema = GitcodeAccountSchema.extend({
  pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false), observePulls: z.boolean().default(false),
  // No notifications API exists on GitCode, so the comment stream is the mention channel and defaults to on (RFC D3).
  observeComments: z.boolean().default(true),
}).strict()
export type GitcodeConfig = z.infer<typeof GitcodeConfigSchema>
const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments' } as const
type Stream = keyof typeof OBSERVED
const PATHS: Record<Stream, string> = { issues: 'issues', pulls: 'pulls', comments: 'issues/comments' }

/** The GitCode kind; fields, scope, policy, channel, thread context and the plugin entry land with their tasks. */
export const gitcodeKind: SourceKind<GitcodeConfig> = {
  kind: SOURCE,
  title: { zh: 'GitCode', en: 'GitCode' },
  description: { zh: '智能体的 GitCode 账号；接收仓库里的 Issue、PR 与评论。', en: "The agent's GitCode account; receives the repository's Issues, pull requests and comments." },
  schema: GitcodeConfigSchema,
  fields: [],
  health: [SOURCE],
}

/** Runs the agent's GitCode CLI with agent-safe flags; `path` is always scoped inside the GitCode repository. */
async function gcApi(ctx: SourceContext, path: string, signal?: AbortSignal): Promise<string> {
  const account = ctx.deployment.gitcode
  if (!account) throw new Error('The GitCode Source has no resolved account')
  return ctx.commands.withSignal(signal).run(account.cli, ['api', path, '--no-interactive', '--no-update-check'])
}

/** Returns an error health once `failures` consecutive polls fail, or undefined so a single interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}

interface Round { started: string; signal?: AbortSignal; failures: string[]; tally: Tally }
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, failures: [], tally: { skipped: 0 } })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || ctx.config(SOURCE) === undefined

/**
 * One polling round: the repository-wide issue, pull and comment streams, each switched on by its own observe flag and
 * failing independently. Streams walk pages newest first with a server-side `since` filter (timezone-aware, URL-encoded;
 * a bare timestamp fails with HTTP 400) and a client-side freshness rule, process items oldest first, and advance the
 * cursor only after every kept item is ingested, so an interrupted round replays safely through Trigger id dedup.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<number> {
  const round = newRound(signal)
  const config = ctx.config<GitcodeConfig>(SOURCE)
  if (!config || !ctx.deployment.gitcode) { ctx.report(SOURCE, health('paused', 'sourceOff')); return config?.pollSeconds ?? 60 }
  for (const stream of Object.keys(OBSERVED) as Stream[]) {
    if (stopped(ctx, round)) return config.pollSeconds
    if (!config[OBSERVED[stream]]) { ctx.state.set(KV.gitcode.stream(stream), undefined); continue }
    try { await readStream(ctx, round, stream) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`${stream}: ${String(error)}`) }
  }
  // Subscribed issue and pull threads read their comments the same way; a failing read records pollError on the Thread,
  // never on the round, so one deleted thread cannot hold the Source's health.
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), thread => pollThread(ctx, round, thread))
  if (round.failures.length) throw new Error(`${round.failures.length} GitCode reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  ctx.report(SOURCE, { state: 'ready', detail: `next poll ≥ ${config.pollSeconds}s${round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : ''}`, at: round.started })
  return config.pollSeconds
}

async function readStream(ctx: SourceContext, round: Round, stream: Stream): Promise<void> {
  const account = ctx.deployment.gitcode!
  const name = KV.gitcode.stream(stream)
  const stored = ctx.state.get(name)
  // `started` records when each stream was switched on; items from before it are ignored, so enabling reads forward only.
  const started: Record<string, string> = { ...stored?.started, [stream]: stored?.started?.[stream] ?? round.started }
  const horizon = Math.floor((Date.parse(round.started) - POLL_HORIZON_MS) / 3_600_000) * 3_600_000
  const since = new Date(Math.max(Date.parse(stored?.since ?? round.started), horizon)).toISOString()
  const items = await fetchPages(ctx, round, PATHS[stream], since)
  const { login: agent } = account
  for (const item of items.reverse()) {
    if (stopped(ctx, round)) throw new Error('The GitCode Source stopped during the poll')
    const at = String(item.updated_at ?? item.created_at ?? '')
    if (!(Date.parse(at) >= Math.max(Date.parse(started[stream]!), horizon))) continue
    // The agent's own messages produce no Triggers; logins resolve case-insensitively, so compare that way.
    if (sameName(String((item.user as { login?: string } | undefined)?.login ?? ''), agent)) continue
    const trigger = translate(stream, item, agent, round)
    if (trigger) await ctx.receive(trigger)
  }
  const newest = Math.max(...items.map(item => Date.parse(String(item.updated_at ?? ''))).filter(Number.isFinite))
  const moved = Number.isFinite(newest) ? cursorAt(new Date(newest).toISOString()) : since
  ctx.state.set(name, { since: Date.parse(moved) > Date.parse(since) ? moved : since, started })
}

/** Pages a list endpoint newest-first (descending order is verified) with a server-side `since` filter, stopping at a short page or an item predating the cursor. */
async function fetchPages(ctx: SourceContext, round: Round, path: string, since: string): Promise<Record<string, unknown>[]> {
  const repository = ctx.deployment.gitcode!.repository
  const items: Record<string, unknown>[] = []
  for (let page = 1; ; page++) {
    const query = `repos/${repository}/${path}?state=all&sort=updated&direction=desc&per_page=100&page=${page}&since=${encodeURIComponent(since)}`
    const listed = z.array(z.record(z.string(), z.unknown())).parse(JSON.parse(await gcApi(ctx, query, round.signal)))
    items.push(...listed)
    // A short page ends the walk; so does a page whose oldest item predates the cursor, since descending order follows.
    if (listed.length < 100 || Date.parse(String(listed.at(-1)?.updated_at ?? '')) < Date.parse(since)) break
  }
  return items
}

/** Names a thread for the panel after its issue or pull detail; ignores absent threads like every other describe. */
function nameThread(ctx: SourceContext, id: string, number: string, title: string): void {
  ctx.threads.patch(`gitcode:${id}`, { title })
  ctx.threads.describe(`gitcode:${id}`, { label: `#${number} ${title}`, facts: { number: { value: `#${number}` } } })
}

/** Reads a subscribed issue or pull thread: repairs its metadata once, then takes in comments newer than its cursor. */
async function pollThread(ctx: SourceContext, round: Round, thread: Thread): Promise<void> {
  const id = thread.ref.id
  const kind = id.startsWith('issue:') ? 'issue' : id.startsWith('pull:') ? 'pull' : undefined
  const number = kind ? id.slice(kind.length + 1) : ''
  if (!kind || !number) throw new Error(`Subscribed thread has no GitCode issue or pull number: ${id}`)
  if (typeof thread.meta.isPr !== 'boolean' || typeof thread.meta.title !== 'string') {
    if (kind === 'issue') {
      const issue = GitcodeIssueSchema.parse(JSON.parse(await gcApi(ctx, `repos/${ctx.deployment.gitcode!.repository}/issues/${number}`, round.signal)))
      ctx.threads.patch(thread.key, { number: String(issue.number), isPr: false, url: issue.html_url, title: issue.title })
      nameThread(ctx, id, String(issue.number), issue.title)
    } else {
      const pull = GitcodePullSchema.parse(JSON.parse(await gcApi(ctx, `repos/${ctx.deployment.gitcode!.repository}/pulls/${number}`, round.signal)))
      ctx.threads.patch(thread.key, { number: String(pull.number), isPr: true, url: pull.html_url, title: pull.title })
      nameThread(ctx, id, String(pull.number), pull.title)
    }
  }
  const checkpoint = KV.gitcode.cursor(id)
  const since = ctx.state.get(checkpoint) ?? thread.createdAt
  const agent = ctx.deployment.gitcode!.login
  const items = (await fetchPages(ctx, round, `${kind === 'issue' ? 'issues' : 'pulls'}/${number}/comments`, since)).reverse()
  for (const item of items) {
    if (stopped(ctx, round)) throw new Error('The GitCode Source stopped during the poll')
    if (!(Date.parse(String(item.updated_at ?? item.created_at ?? '')) >= Date.parse(since))) continue
    if (sameName(String((item.user as { login?: string } | undefined)?.login ?? ''), agent)) continue
    const [comment] = validItems(GitcodeCommentSchema, [item], round.tally)
    const trigger = comment ? commentTrigger(comment, { kind, number }, agent) : undefined
    if (trigger?.text) await ctx.receive(trigger)
  }
  ctx.state.set(checkpoint, cursorAt(round.started))
}

/** Translates one stream item into a Trigger, or undefined for an unreadable item or one without thread routing. */
function translate(stream: Stream, item: Record<string, unknown>, agent: string, round: Round): Trigger | undefined {
  if (stream === 'issues') {
    const [issue] = validItems(GitcodeIssueSchema, [item], round.tally)
    return issue ? issueTrigger(issue, agent) : undefined
  }
  if (stream === 'pulls') {
    const [pull] = validItems(GitcodePullSchema, [item], round.tally)
    return pull ? pullTrigger(pull, agent) : undefined
  }
  const [comment] = validItems(GitcodeCommentSchema, [item], round.tally)
  const number = comment?.target?.issue?.number
  return comment && number != null ? commentTrigger(comment, { kind: 'issue', number }, agent) : undefined
}
