/** GitCode source kind definition, repository polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { GitcodeAccountSchema } from '../deployment.ts'
import { CliError, validItems, type Tally } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import { commentTrigger, issueTrigger, pullTrigger, branchCiTrigger, ciSummary, gitcodeCommit,
  GitcodeCommentSchema, GitcodeIssueSchema, GitcodeJobSchema, GitcodePullSchema, GitcodeRepoSchema, GitcodeRunSchema,
  SOURCE, type CiFailure, type GitcodeRun } from './gitcode-trigger.ts'
import { observePull, readPull, type Pull } from './gitcode-pull.ts'
import { gitcodeLink, sendGitcode } from './gitcode-channel.ts'
import { gitcodeThreadContext } from './gitcode-read.ts'
import type { Thread, Trigger } from '../core/index.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import { cursorAt, pause, pollThreads as pollEach, POLL_HORIZON_MS } from './poll.ts'
import type { Localized, SourceKind } from './kind.ts'

export const GitcodeConfigSchema = GitcodeAccountSchema.extend({
  pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false), observePulls: z.boolean().default(false),
  // No notifications API exists on GitCode, so the comment stream is the mention channel and defaults to on (RFC D3).
  observeComments: z.boolean().default(true),
  // The default branch's pipeline is watched by default too (P4): a failure is the autonomous-fix trigger.
  observeCi: z.boolean().default(true),
}).strict()
export type GitcodeConfig = z.infer<typeof GitcodeConfigSchema>
const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments' } as const
type Stream = keyof typeof OBSERVED
const PATHS: Record<Stream, string> = { issues: 'issues', pulls: 'pulls', comments: 'issues/comments' }

/** The GitCode kind definition: what it listens to, how it is addressed, and how replies leave. */
export const gitcodeKind: SourceKind<GitcodeConfig> = {
  kind: SOURCE,
  title: { zh: 'GitCode', en: 'GitCode' },
  description: { zh: '智能体的 GitCode 账号；接收仓库里的 Issue 与 issue 评论，以及已订阅 PR 的评论（GitCode 无仓库级 PR 评论流）。', en: "The agent's GitCode account; receives the repository's Issues and issue comments, and comments on pull requests it is subscribed to (GitCode has no repo-wide PR comment stream)." },
  schema: GitcodeConfigSchema,
  fields: [
    { key: 'repository', type: 'text', pattern: '[A-Za-z0-9_.\-]+/[A-Za-z0-9_.\-]+', label: { zh: '监听的仓库', en: 'Repository' },
      hint: { zh: '写作 owner/name。这个来源接收这个仓库的 Issue、PR 与评论；保存时检查智能体账号能否读取它，然后重启 dsh-superagent。', en: 'Written owner/name. This Source receives the repository\'s Issues, pull requests and comments; saving checks that the agent account can read it, then restarts dsh-superagent.' } },
    { key: 'cli', type: 'text', label: { zh: '智能体的 GitCode CLI', en: 'Agent GitCode CLI' },
      hint: { zh: '命令名或绝对路径，通常是用 GC_CONFIG_DIR 登录智能体账号的 gc 包装脚本。智能体以它登录的账号行事。保存时读取账号，然后重启 dsh-superagent。', en: 'A command name or absolute path, usually a gc wrapper signed in to the agent account through GC_CONFIG_DIR. The agent acts as the account it is signed in to. Saving reads the account, then restarts dsh-superagent.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。', en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: 'GitCode 没有账号通知，评论流是 @ 的来源，默认打开。策略的接收表决定哪些评论成为候选。', en: 'GitCode has no account notifications, so the comment stream is where mentions arrive; it is on by default. The Policy\'s admission table decides which comments become candidates.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: { zh: '默认分支的流水线失败与恢复会收到，由策略的接收表决定是否成为候选。GitCode 没有通知，默认打开。', en: 'Failures of the default branch\'s pipeline, and its recovery, are received; the Policy\'s admission table decides whether they become candidates. GitCode has no notifications, so it is on by default.' } },
  ],
  health: [SOURCE],
  // A comment joins the comments row; an issue or pull joins its own; everything is listened to.
  scope: ({ meta }, config) => {
    // CI is scoped only as the default branch's; a PR's own CI (no branch) stays unscoped whatever kind it carries (P4 ruling: main only).
    if (meta.ci === true) return typeof meta.branch === 'string'
      ? { listened: true, observed: config.observeCi, row: 'ci' } : { listened: true, observed: false }
    if (meta.commentId != null) return { listened: true, observed: config.observeComments, row: 'comments' }
    if (meta.kind === 'issue') return { listened: true, observed: config.observeIssues, row: 'issues' }
    if (meta.kind === 'pull') return { listened: true, observed: config.observePulls, row: 'pulls' }
    return { listened: true, observed: false }
  },
  channel: { send: sendGitcode, link: gitcodeLink },
  threadContext: gitcodeThreadContext,
  // A bare number cannot tell an issue from a pull (their numberings are independent), so name both; only existing Threads match.
  find: query => {
    const number = (/^#?(\d+)$/.exec(query.trim()) ?? /gitcode\.com\/[^/]+\/[^/]+\/(?:merge_requests|pulls|issues)\/(\d+)/.exec(query))?.[1]
    if (!number) return { threads: [], terms: [] }
    if (/\/(?:merge_requests|pulls)\//.test(query)) return { threads: [`${SOURCE}:pull:${number}`], terms: [] }
    if (/\/issues\//.test(query)) return { threads: [`${SOURCE}:issue:${number}`], terms: [] }
    return { threads: [`${SOURCE}:issue:${number}`, `${SOURCE}:pull:${number}`], terms: [] }
  },
  policy: {
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]+$/) }).strict()).optional(),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitCode 账号', en: 'GitCode accounts that may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9_.\-]+' }] },
      { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
        hint: { zh: 'GitCode 的评论不区分机器人与账号（type 恒为空），名单里的登录名（例如 openLiBingCI）的评论在来源收到时成为推断的候选。它们不能发起明确的请求，也不能停止工单。', en: 'GitCode comments carry no bot marker (user.type is always empty), so a login on this list, such as openLiBingCI, has its received comments become inferred candidates. They never make an explicit request or stop a ticket.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '登录名', en: 'Login' }, pattern: '[A-Za-z0-9_.\-]+' }] },
    ],
    explicit: { zh: '名单里的账号在 Issue、PR 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue, pull request or comment.' },
    rows(stored) {
      const config = GitcodeConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined): Localized => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: 'issues' | 'pulls' | 'comments', label: Localized, observed: boolean | undefined) =>
        ({ id, label, note: note(observed), cells: { listedUnaddressed: !!observed, unlistedAddressed: true, unlistedUnaddressed: !!observed } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }, config.observeIssues),
        row('pulls', { zh: '新 PR', en: 'New pull requests' }, config.observePulls),
        row('comments', { zh: '评论', en: 'Comments' }, config.observeComments),
        // CI has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' },
          note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITCODE_REPOSITORY', description: { zh: '这个来源监听的仓库，owner/name。智能体在这里开的 PR，分支最后一段是 DSH_SUPERAGENT_NAME 时（例如 agent/$DSH_SUPERAGENT_NAME）会关联到工单', en: 'The repository this Source watches, as owner/name. A PR the agent opens here from a branch whose last path segment is DSH_SUPERAGENT_NAME (for example agent/$DSH_SUPERAGENT_NAME) binds to the ticket' } },
      { key: 'DSH_SUPERAGENT_GITCODE_ACCOUNT', description: { zh: '智能体的 GitCode 账号；gc 以它登录，除它以外的账号或凭据一律不用', en: 'The agent\'s GitCode account. gc is signed in to it; use gc for every GitCode operation, and never another account or credential' } },
      { key: 'DSH_SUPERAGENT_GITCODE_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱。这里的 git 没有身份：按提示词写明的作者提交，没有写明时用智能体账号和这个邮箱', en: 'Commit email of the agent\'s account. git has no identity here: commit as the author these instructions name, or as the agent\'s account with this email when they name none' } },
      { key: 'DSH_SUPERAGENT_GITCODE_NUMBER', description: { zh: '接下工单的 Issue 或 PR 编号；工单不是从 GitCode 来的时为空', en: 'Number of the Issue or PR that started the ticket; empty when the ticket did not start on GitCode' } },
      { key: 'DSH_SUPERAGENT_GITCODE_PR_HEAD', description: { zh: '接下工单的 PR 的 head 引用 refs/merge-requests/<编号>/head；不是 PR 时为空', en: 'Head ref refs/merge-requests/<number>/head of the PR that started the ticket; empty when it was not a PR' } },
    ],
    values: ({ deployment, trigger }) => {
      const mine = trigger?.threads[0]?.source === SOURCE
      const number = mine ? Number(trigger.meta.number) || 0 : 0
      return { DSH_SUPERAGENT_GITCODE_REPOSITORY: deployment.gitcode.repository, DSH_SUPERAGENT_GITCODE_ACCOUNT: deployment.gitcode.login,
        DSH_SUPERAGENT_GITCODE_COMMIT_EMAIL: deployment.gitcode.email, DSH_SUPERAGENT_GITCODE_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITCODE_PR_HEAD: number && trigger?.meta.kind === 'pull' ? `refs/merge-requests/${number}/head` : '' }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment?.gitcode
    ? { cli: { zh: `当前账号 @${deployment.gitcode.login}`, en: `Current account @${deployment.gitcode.login}` } }
    : {},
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

interface Round { started: string; signal?: AbortSignal; failures: string[]; tally: Tally; pulls: Map<number, Promise<Pull>> }
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, failures: [], tally: { skipped: 0 }, pulls: new Map() })

const today = (): string => new Date().toISOString().slice(0, 10)
/** Counts one own-account message skipped today — by its item id, so a conversation the rounds re-read counts once
 * (#45) — surfacing it in the health detail, so an operator can answer "why no response" for a mention posted from
 * the agent's own account instead of digging through the platform (#37). */
function countOwnSkip(ctx: SourceContext, id: unknown): void {
  const day = today()
  const stored = ctx.state.get(KV.gitcode.ownSkips)
  const seen = stored?.date === day ? stored.seen ?? [] : []
  const name = String(id ?? '')
  if (name && seen.includes(name)) return
  ctx.state.set(KV.gitcode.ownSkips, { date: day, count: seen.length ? stored!.count + 1 : 1, seen: [...seen.slice(-199), name] })
}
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
  if (!config) { ctx.report(SOURCE, health('paused', 'sourceOff')); return 60 }
  // An enabled Source whose account failed setup stays paused with the problem's detail, never as merely off.
  if (!ctx.deployment.gitcode) {
    ctx.report(SOURCE, ctx.problem ? { state: 'paused', detail: ctx.problem.detail } : health('paused', 'sourceOff'))
    return config.pollSeconds
  }
  for (const stream of Object.keys(OBSERVED) as Stream[]) {
    if (stopped(ctx, round)) return config.pollSeconds
    if (!config[OBSERVED[stream]]) { ctx.state.set(KV.gitcode.stream(stream), undefined); continue }
    try { await readStream(ctx, round, stream) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`${stream}: ${String(error)}`) }
  }
  // The default branch's CI is its own observation, not a cursor stream: switching it off clears the baseline
  // (the failing set and the run cache) but keeps the revision counter, so future trigger ids stay unique.
  if (!config.observeCi) {
    const seen = ctx.state.get(KV.gitcode.branchCi)
    ctx.state.set(KV.gitcode.branchCi, seen && { revision: seen.revision })
  } else {
    try { await pollBranchCi(ctx, round) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`default branch CI: ${String(error)}`) }
  }
  // Subscribed issue and pull threads read their comments the same way; a failing read records pollError on the Thread.
  // A 404 is a deleted thread and stays quiet, but any other persistent failure also fails the round, so a permanently
  // unreadable thread escalates to the Source's error health instead of keeping it ready forever.
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), thread => pollThread(ctx, round, thread)
    .catch((error: unknown) => {
      if (!stopped(ctx, round) && (!(error instanceof CliError) || error.code !== 404)) round.failures.push(`thread ${thread.ref.id}: ${String(error)}`)
      throw error
    }))
  if (round.failures.length) throw new Error(`${round.failures.length} GitCode reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  // Own-account skips stay visible for the whole day: the counter outlives the round that skipped them (#37).
  const own = ctx.state.get(KV.gitcode.ownSkips)
  const ownSkipped = own?.date === today() && own.count ? `; ${own.count} own-account messages skipped in 24h` : ''
  ctx.report(SOURCE, { state: 'ready', detail: `next poll ≥ ${config.pollSeconds}s${round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : ''}${ownSkipped}`, at: round.started })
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
    if (sameName(String((item.user as { login?: string } | undefined)?.login ?? ''), agent)) { countOwnSkip(ctx, item.id); continue }
    const trigger = translate(stream, item, agent, round)
    if (trigger) await ctx.receive(trigger)
  }
  // PR conversation comments are invisible to the repo-wide comments listing (v5 covers issue comments only, and
  // no repo-wide PR-comment endpoint exists): walk every pull active since the cursor and take its conversation
  // comments (#38). A comment updates its pull's updated_at, so an active pull never hides a fresh comment.
  const pullComments = stream === 'comments' ? await readPullConversations(ctx, round, since, started[stream]!, horizon) : []
  const newest = Math.max(...[...items, ...pullComments].map(item => Date.parse(String(item.updated_at ?? ''))).filter(Number.isFinite))
  const moved = Number.isFinite(newest) ? cursorAt(new Date(newest).toISOString()) : since
  ctx.state.set(name, { since: Date.parse(moved) > Date.parse(since) ? moved : since, started })
}

/**
 * Reads the conversation comments of every pull request active since `since`, receiving each as a pull-comment
 * Trigger. The repo-wide comments listing covers issue comments only, so a mention in a PR conversation arrives
 * through this walk; the descending `updated` order ends the pulls walk at the first stale page.
 */
async function readPullConversations(ctx: SourceContext, round: Round, since: string, started: string, horizon: number): Promise<Record<string, unknown>[]> {
  const { login: agent } = ctx.deployment.gitcode!
  const active = (await fetchPages(ctx, round, 'pulls', since))
    .filter(item => Date.parse(String(item.updated_at ?? item.created_at ?? '')) >= Date.parse(since))
  const comments: Record<string, unknown>[] = []
  for (const pull of active) {
    const number = Number((pull as { number?: number }).number)
    if (!Number.isFinite(number)) continue
    const listed = (await fetchPages(ctx, round, `pulls/${number}/comments`, since)).reverse()
    comments.push(...listed)
    for (const item of listed) {
      if (stopped(ctx, round)) throw new Error('The GitCode Source stopped during the poll')
      const at = String(item.updated_at ?? item.created_at ?? '')
      if (!(Date.parse(at) >= Math.max(Date.parse(started), horizon))) continue
      if (sameName(String((item.user as { login?: string } | undefined)?.login ?? ''), agent)) { countOwnSkip(ctx, item.id); continue }
      const [comment] = validItems(GitcodeCommentSchema, [item], round.tally)
      const trigger = comment ? commentTrigger(comment, { kind: 'pull', number }, agent) : undefined
      if (trigger?.text) await ctx.receive(trigger)
    }
  }
  return comments
}

/** Pages a list endpoint newest-first (descending order is verified) with a server-side `since` filter, stopping at a short page or an item predating the cursor. */
/** Reads a pull request at most once per polling round, for lifecycle observation and thread metadata alike. */
async function pull(ctx: SourceContext, round: Round, number: number): Promise<Pull> {
  let read = round.pulls.get(number)
  if (!read) {
    read = readPull(ctx, number, round.signal)
    round.pulls.set(number, read)
  }
  return read
}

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
  // The default branch's CI Thread has no Issue or pull to read; its CI arrives as Triggers.
  if (id.startsWith('ci:')) return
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
  // A pull thread's lifecycle is observed each round: merge or close ends the ticket, a reopened agent PR rebinds.
  // The detail is read once per round, shared by every thread that names the same PR.
  if (kind === 'pull') await pull(ctx, round, Number(number)).then(pr => observePull(ctx, pr))
  const checkpoint = KV.gitcode.cursor(id)
  const since = ctx.state.get(checkpoint) ?? thread.createdAt
  const agent = ctx.deployment.gitcode!.login
  const items = (await fetchPages(ctx, round, `${kind === 'issue' ? 'issues' : 'pulls'}/${number}/comments`, since)).reverse()
  for (const item of items) {
    if (stopped(ctx, round)) throw new Error('The GitCode Source stopped during the poll')
    if (!(Date.parse(String(item.updated_at ?? item.created_at ?? '')) >= Date.parse(since))) continue
    if (sameName(String((item.user as { login?: string } | undefined)?.login ?? ''), agent)) { countOwnSkip(ctx, item.id); continue }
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

/**
 * Reads the default branch's pipeline and triggers on changes of its failing set: the failed jobs of each workflow's
 * newest run at the branch HEAD. The first observation (or a renamed default branch) is only a baseline; runs still in
 * flight retain the previous set, so recovery is reported once everything finished; a run's failed jobs are cached by
 * its run id, so an unchanged run costs no job reads (github `pollBranchCi` parity, on the Actions family).
 */
async function pollBranchCi(ctx: SourceContext, round: Round): Promise<void> {
  const account = ctx.deployment.gitcode!
  const repository = account.repository
  const branch = GitcodeRepoSchema.parse(JSON.parse(await gcApi(ctx, `repos/${repository}`))).default_branch
  if (!branch) throw new Error('The repository reports no default branch')
  const head = z.looseObject({ sha: z.string() }).parse(JSON.parse(await gcApi(ctx, `repos/${repository}/commits/${encodeURIComponent(branch)}`))).sha
  const flags = ['--no-interactive', '--no-update-check']
  const action = async (args: string[]): Promise<string> => ctx.commands.withSignal(round.signal).run(account.cli, [...args, ...flags])
  const listed = z.array(GitcodeRunSchema).parse(JSON.parse(await action(['actions', 'run', 'list', '-R', repository,
    '--branch', branch, '--commit', head, '--json'])))
  const newest = new Map<string, GitcodeRun>()
  for (const item of listed) if (item.head_sha === head && !newest.has(item.workflow_id)) newest.set(item.workflow_id, item)
  const previous = ctx.state.get(KV.gitcode.branchCi)
  const known = previous?.branch === branch ? previous.failures : undefined
  const runs: Record<string, { id: string; jobs: { name: string; id: string }[] }> = {}
  const failed: { name: string; id: string }[] = []
  for (const [workflow, item] of newest) {
    // In-flight and green runs cache nothing, so a run that finishes after a RUNNING observation is still read.
    if (item.status !== 'FAILED') continue
    const cached = previous?.runs?.[workflow]
    const jobs = cached && cached.id === item.workflow_run_id ? cached.jobs
      : z.array(GitcodeJobSchema).parse(JSON.parse(await action(['actions', 'job', 'list', item.workflow_run_id, '-R', repository, '--json'])))
        .filter(job => job.status === 'FAILED').map(job => ({ name: job.name, id: job.id }))
    runs[workflow] = { id: item.workflow_run_id, jobs }
    failed.push(...jobs)
  }
  const names = [...new Set(failed.map(job => job.name))].sort()
  const inFlight = (status: string): boolean => status === 'RUNNING' || status === 'PAUSED' || status === 'SUSPEND'
  const anyInFlight = [...newest.values()].some(item => inFlight(item.status))
  // Retain the previous failures while runs are in flight, so recovery is reported once everything finished.
  const now = names.length || !anyInFlight ? names : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    const failing: CiFailure[] = [...newest.entries()].flatMap(([workflow, item]) => {
      const jobs = runs[workflow]?.jobs ?? []
      return jobs.length ? [{ workflow: item.workflow_name ?? workflow, runNumber: item.run_number, runId: item.workflow_run_id, jobs }] : []
    })
    const first = failing[0]
    // The fallback run is the newest at the branch head — the same head-filtered set the failure set comes from —
    // never an unfiltered list entry; with no run at the head, the trigger carries no run metadata at all.
    const fallback = newest.values().next().value
    const run = first ? { number: first.runNumber, id: first.runId }
      : fallback ? { number: fallback.run_number, id: fallback.workflow_run_id } : undefined
    await ctx.receive(branchCiTrigger(branch, head, revision, run,
      ciSummary(repository, branch, head, failing, known), gitcodeCommit(repository, head)))
    ctx.threads.describe(`${SOURCE}:ci:${branch}`, { label: `CI on ${branch}`, facts: { ci: { value: now.length ? `${now.length} failing` : 'green' } } })
  }
  ctx.state.set(KV.gitcode.branchCi, { branch, failures: now, revision, runs })
}

export const name = 'dsh-superagent-gitcode'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(gitcodeKind), 'gitcode: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, gitcodeKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report(SOURCE, { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
/** Runs polling rounds until stopped: paused before setup resolves or while the Source is off, counting failures toward the error threshold. */
export async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then nothing is polled.
  if (!ctx.configured()) { ctx.report(SOURCE, health('paused', 'setupPending')); return }
  while (!signal.aborted) {
    const config = ctx.config<GitcodeConfig>(SOURCE)
    let interval = 60
    try {
      if (config) interval = await pollRound(ctx, signal)
      else ctx.report(SOURCE, health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report(SOURCE, failed)
    }
    await pause(Math.max(interval, ctx.config<GitcodeConfig>(SOURCE)?.pollSeconds ?? 60) * 1000, signal)
  }
}
