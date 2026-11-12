/** GitCode M2 at mock level: a mention becomes a ticket, its worker binds a PR, and the merge ends the ticket. */
import { afterEach, expect, it, vi } from 'vitest'
import { commentTrigger } from '../src/sources/gitcode-trigger.ts'
import { observePull } from '../src/sources/gitcode-pull.ts'
import { gitcodeKind } from '../src/sources/gitcode.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { Commands } from '../src/infra/commands.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

it('takes a GitCode mention through to a bound and merged pull request end to end', async () => {
  h = await startRuntime()
  const at = new Date().toISOString()
  // The admission window reads the issue and its comments through the CLI; answer them for issue 1.
  vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program: string, args: string[]) => String(args[1]).includes('issues/1/comments')
    ? JSON.stringify([{ id: 98, body: 'earlier comment', user: { login: 'alice' }, created_at: at, updated_at: at }])
    : String(args[1]).includes('issues/1')
      ? JSON.stringify({ id: 1, number: '1', title: '修复一下标题', state: 'open', body: '@agent-bot 修复一下标题', user: { login: 'alice' },
        created_at: at, updated_at: at, html_url: 'https://gitcode.com/acme/widgets/issues/1' })
      : '{"ok":true,"data":{}}')
  const mention = commentTrigger({ id: 99, body: '@agent-bot 修复一下标题', user: { login: 'alice' }, created_at: at, updated_at: at,
    target: { issue: { id: 1, title: 'T', number: '1' } } }, { kind: 'issue', number: '1' }, 'agent-bot')
  const { ticket, sessionId } = await h.acceptedTicket(mention)
  expect(ticket.mandate).toMatchObject({ strength: 'explicit' })
  expect(runtimeThread(h, 'gitcode:issue:1')).toEqual([ticket.id])
  // The worker reports the PR it opened from the ticket's branch, and the executor's claim binds it.
  const branch = `agent/${ticket.execution!.name}`
  vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program: string, args: string[]) => String(args[1]).includes('pulls/42')
    ? JSON.stringify({ id: 7, number: '42', title: 'Fix', state: 'open', html_url: 'https://gitcode.com/acme/widgets/merge_requests/42',
      user: { login: 'agent-bot' }, head: { sha: 'h', ref: branch, repo: { full_name: 'acme/widgets' } }, base: { ref: 'main' } })
    : '{"ok":true,"data":{}}')
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'pr open', pr_number: 42 })
  expect(h.runtime.store.tickets.get(ticket.id)?.follows).toContainEqual({ thread: 'gitcode:pull:42', own: true })
  expect(runtimeThread(h, 'gitcode:pull:42')).toEqual([ticket.id])
  // The worker reports ready, and the merge then ends the ticket with its PR (the Engine's rule).
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'fixed and verified' })
  // The PR merges on GitCode: the ticket ends, and the Feishu channel hears of it once.
  const mergedAt = '2026-11-12T00:00:00Z'
  await observePull(h.runtime.context(gitcodeKind), { id: 7, number: '42', title: 'Fix', state: 'merged', merged_at: mergedAt,
    html_url: 'https://gitcode.com/acme/widgets/merge_requests/42', user: { login: 'agent-bot' },
    head: { sha: 'h', ref: branch, repo: { full_name: 'acme/widgets' } }, base: { ref: 'main' } })
  expect(h.runtime.store.tickets.get(ticket.id)).toMatchObject({ ended: { by: 'executor', outcome: 'merged' } })
  expect(Date.parse(h.runtime.store.tickets.get(ticket.id)!.ended!.at)).toBeGreaterThanOrEqual(Date.parse(mergedAt))
})

const runtimeThread = (host: Host, key: string): string[] | undefined => host.runtime.store.threads.get(key)?.subscriptions
