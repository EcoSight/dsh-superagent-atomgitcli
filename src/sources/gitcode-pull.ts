/** GitCode pull request binding, lifecycle observation, and terminal notification helpers. */
import { key, liveTicket, type Follow, type OutboundMessage, type Ticket, type ThreadFact } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { gitcodePage, GitcodePullSchema, SOURCE, threadId, type GitcodePull } from './gitcode-trigger.ts'

/** A pull request as the v5 detail endpoint returns it; `number` is the parsed (string) per-repository number. */
export type Pull = GitcodePull
export const readPull = async (ctx: SourceContext, number: number | string, signal?: AbortSignal): Promise<Pull> => {
  const account = ctx.deployment.gitcode
  if (!account) throw new Error('The GitCode Source has no resolved account')
  return GitcodePullSchema.parse(JSON.parse(await ctx.commands.withSignal(signal)
    .run(account.cli, ['api', `repos/${account.repository}/pulls/${number}`, '--no-interactive', '--no-update-check'])))
}
const PULL_THREAD_PREFIX = `${SOURCE}:pull:`
const pullNumber = (thread: string): number | undefined =>
  thread.startsWith(PULL_THREAD_PREFIX) ? Number(thread.slice(PULL_THREAD_PREFIX.length)) : undefined
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => pullNumber(item.thread) ?? [])
export const pullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => pullsOf(ticket, true).at(-1) ?? pullsOf(ticket).at(-1)
/** True when the PR was opened by the agent account from the repository the GitCode Source watches (not a fork). */
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name?: string | null } | null } | null },
  deployment: Pick<Deployment, 'gitcode' | 'repository'>): boolean =>
  !!deployment.gitcode && sameName(pr.user.login, deployment.gitcode.login)
  && sameName(pr.head?.repo?.full_name ?? '', deployment.gitcode.repository)
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `agent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
const AUTO_MERGE_OFF: ThreadFact | null = null

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on
 * the ticket's branch, enforcing that one PR binds to at most one open ticket.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or not open (not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const started = source?.source === SOURCE && source.meta.kind === 'pull' && String(source.meta.number) === String(pr.number)
  const opened = agentPull(pr, ctx.deployment) && ticketBranch(ticket, pr.head?.ref ?? '')
  if (!started && !opened) {
    const { login } = ctx.deployment.gitcode ?? { login: '' }
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no PR exists`
  }
  const owner = ctx.tickets.open().find(item => pullsOf(item, true).includes(Number(pr.number)))
  if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  const follow = ticket.follows?.find(item => item.thread === `${PULL_THREAD_PREFIX}${pr.number}`)
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pr, opened)
  return undefined
}
/**
 * Reconciles a polled PR's state with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open
 * PR; a PR whose state is `merged` or `closed` (v5's distinct states) reports the thread closed to the Engine.
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull): Promise<boolean> {
  const ended = pr.state !== 'open'
  if (ended) closePull(ctx, pr)
  else {
    const candidates = agentPull(pr, ctx.deployment) ? ctx.tickets.open().filter(ticket => ticketBranch(ticket, pr.head?.ref ?? '')) : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => item.thread === `${PULL_THREAD_PREFIX}${pr.number}` && item.closed)
    if (ticket && (reopened || pullsOf(ticket, true).every(number => number === Number(pr.number)))) claimPull(ctx, ticket.id, pr)
  }
  // GitCode has no auto-merge (RFC D6); the fact is explicitly cleared like any stale one.
  ctx.threads.describe(`${SOURCE}:${threadId('pull', pr.number)}`, { facts: { autoMerge: AUTO_MERGE_OFF } })
  return ended
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean): void {
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: threadId('pull', pr.number) }, own)
    ctx.threads.patch(`${PULL_THREAD_PREFIX}${pr.number}`, { number: String(pr.number), isPr: true, url: pr.html_url, prAuthor: pr.user.login })
  })
}
/** Reports a merged or closed PR once to the open tickets that follow it; their subscription stays so a later human comment resumes the ticket. */
function closePull(ctx: SourceContext, pr: Pull): void {
  if (!ctx.tickets.open().some(ticket => pullsOf(ticket, true).includes(Number(pr.number)))) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  ctx.tickets.threadClosed({ source: SOURCE, id: threadId('pull', pr.number) }, pr.state === 'merged' ? 'merged' : 'closed', at)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string, repository: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && pullNumber(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const number = pullNumber(follow.thread)!
  const url = gitcodePage(repository, 'pull', number)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  // GitCode timelines already show the merge or closure, so GitCode channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal', String(number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
