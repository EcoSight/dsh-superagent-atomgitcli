/** GitCode M3 at mock level: a default-branch CI failure becomes an inferred ticket, its recovery reaches the open ticket, and the subscribed CI thread polls clean. */
import { afterEach, expect, it, vi } from 'vitest'
import { branchCiTrigger, gitcodeCommit } from '../src/sources/gitcode-trigger.ts'
import { gitcodeKind, pollRound } from '../src/sources/gitcode.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { Commands } from '../src/infra/commands.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

it('takes a GitCode CI failure to an inferred ticket, its recovery to the open ticket, and the CI thread polls clean', async () => {
  h = await startRuntime()
  // The admission gate is the stored table: set the ci cell (the rules already carry ci by default, the eval mode is auto).
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, policy: { ...settings.policy, sources: { ...settings.policy.sources,
    gitcode: { ...settings.policy.sources.gitcode, admission: { ci: { unlistedUnaddressed: 'inferred' } } } } } })
  const sha = '7584257be844d9416cf69330fd4ba5dc9de76960'
  const failure = branchCiTrigger('main', sha, 1, { number: 3, id: 'r1' },
    'Default-branch CI on main failed at 7584257 (1 failing jobs).\n- CI run #3: Check failed\nJobs: gitcode/runs/r1; full logs: gc actions job log r1 j1 -R acme/widgets',
    gitcodeCommit('acme/widgets', sha))
  h.runtime.receive(failure)
  await h.runtime.idle()
  expect(h.candidates()).toEqual([failure.id])
  await h.runTool(h.runtime.masterId, 'orchestrator_eval', { trigger_id: failure.id })
  const decided = await h.runTool(h.runtime.masterId, 'orchestrator_eval_decide', { trigger_id: failure.id, decision: 'accept',
    title: '恢复流水线', worktree_name: 'fix-ci', scope: 'the failing Check job', reason: 'default-branch pipeline failure',
    intent_evidence: 'the trigger names the failing job',
    rule_assessments: [{ rule_id: 'copy', matched: false, reason: 'no' }, { rule_id: 'visual', matched: false, reason: 'no' },
      { rule_id: 'ci', matched: true, reason: 'the default branch failed' }],
    direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'the failure names its job' } }) as { ticket: { ticket_id: string } }
  const ticket = h.runtime.store.tickets.get(decided.ticket.ticket_id)!
  expect(ticket.mandate).toMatchObject({ strength: 'inferred', basis: { via: 'admission', rules: ['ci'] } })
  expect(h.runtime.store.threads.get('gitcode:ci:main')?.subscriptions).toEqual([ticket.id])
  // The recovery on the same thread reaches the open ticket's worker; it never opens a second ticket.
  const recovery = branchCiTrigger('main', 'fff0000000000000000000000000000000000000', 2, { number: 4, id: 'r2' },
    'Default-branch CI on main recovered at fff0000 (previously failing: Check).', gitcodeCommit('acme/widgets', 'fff0000000000000000000000000000000000000'))
  h.runtime.receive(recovery)
  await h.runtime.idle()
  expect(h.runtime.store.tickets.list()).toHaveLength(1)
  expect(h.relays(`worker-${ticket.id}`).length).toBeGreaterThan(0)
  // The subscribed CI thread survives a polling round: the ci: skip leaves it unread and healthy.
  vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program: string, args: string[]) =>
    String(args[1]) === 'repos/acme/widgets' ? JSON.stringify({ full_name: 'acme/widgets', default_branch: 'main' })
      : String(args[1]).endsWith('/commits/main') ? JSON.stringify({ sha })
        : '[]')
  await pollRound(h.runtime.context(gitcodeKind))
  expect(h.runtime.store.threads.get('gitcode:ci:main')?.meta).not.toHaveProperty('pollError')
})
