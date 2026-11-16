/** GitCode M3 at mock level: a default-branch CI failure becomes an inferred ticket, its recovery reaches the open ticket, and the subscribed CI thread polls clean. */
import { afterEach, expect, it, vi, type Mock } from 'vitest'
import { branchCiTrigger, gitcodeCommit } from '../src/sources/gitcode-trigger.ts'
import { gitcodeKind, pollRound } from '../src/sources/gitcode.ts'
import { key } from '../src/core/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { Commands } from '../src/infra/commands.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

/** A commands mock that serves the acme/widgets repository on `main` at `sha`, the CI run list `listed`, and the job list `jobs`. */
const ciMock = (sha: string, listed: unknown[], jobs: unknown[]): Mock => vi.spyOn(Commands.prototype, 'run')
  .mockImplementation(async (_program: string, args: string[]) => {
    if (args[0] === 'api') {
      const path = String(args[1])
      if (path === 'repos/acme/widgets') return JSON.stringify({ full_name: 'acme/widgets', default_branch: 'main' })
      if (path.endsWith('/commits/main')) return JSON.stringify({ sha })
      return '[]'
    }
    if (args[0] === 'actions' && args[1] === 'run') return JSON.stringify(listed)
    if (args[0] === 'actions' && args[1] === 'job') return JSON.stringify(jobs)
    throw new Error(`unexpected command ${args[0] ?? ''}`)
  })
const runAt = (workflow: string, name: string, status: string, head: string, id: string, number: number) =>
  ({ workflow_run_id: id, workflow_id: workflow, workflow_name: name, status, event: 'push', head_branch: 'main', head_sha: head, run_number: number })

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

it('picks the recovery run from the runs at the branch head, never from an unfiltered list entry', async () => {
  h = await startRuntime()
  const sha = '7584257be844d9416cf69330fd4ba5dc9de76960'
  const other = '1111111111111111111111111111111111111111'
  const jobs = [{ id: 'j1', name: 'Check', status: 'FAILED' }]
  const mock = ciMock(sha, [runAt('w1', 'CI', 'COMPLETED', sha, 'r1', 3)], jobs)
  await pollRound(h.runtime.context(gitcodeKind)) // Baseline: green, no trigger.
  mock.mockImplementation(async (_program: string, args: string[]) => {
    if (args[0] === 'api') {
      const path = String(args[1])
      if (path === 'repos/acme/widgets') return JSON.stringify({ full_name: 'acme/widgets', default_branch: 'main' })
      if (path.endsWith('/commits/main')) return JSON.stringify({ sha })
      return '[]'
    }
    if (args[0] === 'actions' && args[1] === 'run') return JSON.stringify([runAt('w1', 'CI', 'FAILED', sha, 'r2', 4)])
    if (args[0] === 'actions' && args[1] === 'job') return JSON.stringify(jobs)
    throw new Error(`unexpected command ${args[0] ?? ''}`)
  })
  await pollRound(h.runtime.context(gitcodeKind)) // Failure: a trigger at revision 1.
  expect(h.runtime.store.triggers.get(key('gitcode-ci', 'branch:main', '1'))?.meta).toMatchObject({ runId: 'r2' })
  // Recovery: the run list's first entry is at another commit; the trigger's run comes from the head-filtered newest.
  mock.mockImplementation(async (_program: string, args: string[]) => {
    if (args[0] === 'api') {
      const path = String(args[1])
      if (path === 'repos/acme/widgets') return JSON.stringify({ full_name: 'acme/widgets', default_branch: 'main' })
      if (path.endsWith('/commits/main')) return JSON.stringify({ sha })
      return '[]'
    }
    if (args[0] === 'actions' && args[1] === 'run') return JSON.stringify([runAt('w2', 'Other', 'COMPLETED', other, 'r9', 9), runAt('w1', 'CI', 'COMPLETED', sha, 'r3', 5)])
    throw new Error(`unexpected command ${args[0] ?? ''}`)
  })
  await pollRound(h.runtime.context(gitcodeKind))
  expect(h.runtime.store.triggers.get(key('gitcode-ci', 'branch:main', '2'))?.meta).toMatchObject({ ci: true, branch: 'main', runId: 'r3', runNumber: '5' })
})

it('omits the recovery run metadata when no run at all sits at the branch head', async () => {
  h = await startRuntime()
  const sha = '7584257be844d9416cf69330fd4ba5dc9de76960'
  const other = '1111111111111111111111111111111111111111'
  const jobs = [{ id: 'j1', name: 'Check', status: 'FAILED' }]
  const mock = ciMock(sha, [runAt('w1', 'CI', 'COMPLETED', sha, 'r1', 3)], jobs)
  await pollRound(h.runtime.context(gitcodeKind)) // Baseline: green.
  mock.mockImplementation(async (_program: string, args: string[]) => {
    if (args[0] === 'api') {
      const path = String(args[1])
      if (path === 'repos/acme/widgets') return JSON.stringify({ full_name: 'acme/widgets', default_branch: 'main' })
      if (path.endsWith('/commits/main')) return JSON.stringify({ sha })
      return '[]'
    }
    if (args[0] === 'actions' && args[1] === 'run') return JSON.stringify([runAt('w1', 'CI', 'FAILED', sha, 'r2', 4)])
    if (args[0] === 'actions' && args[1] === 'job') return JSON.stringify(jobs)
    throw new Error(`unexpected command ${args[0] ?? ''}`)
  })
  await pollRound(h.runtime.context(gitcodeKind)) // Failure at revision 1.
  // Recovery with only a run at another commit: no run at the head, so no run metadata at all.
  mock.mockImplementation(async (_program: string, args: string[]) => {
    if (args[0] === 'api') {
      const path = String(args[1])
      if (path === 'repos/acme/widgets') return JSON.stringify({ full_name: 'acme/widgets', default_branch: 'main' })
      if (path.endsWith('/commits/main')) return JSON.stringify({ sha })
      return '[]'
    }
    if (args[0] === 'actions' && args[1] === 'run') return JSON.stringify([runAt('w2', 'Other', 'COMPLETED', other, 'r9', 9)])
    throw new Error(`unexpected command ${args[0] ?? ''}`)
  })
  await pollRound(h.runtime.context(gitcodeKind))
  const recovery = h.runtime.store.triggers.get(key('gitcode-ci', 'branch:main', '2'))
  expect(recovery?.meta).toMatchObject({ ci: true, branch: 'main' })
  expect(recovery?.meta).not.toHaveProperty('runId')
  expect(recovery?.meta).not.toHaveProperty('runNumber')
})

it('encodes a slash default branch into the commit path, the form the v5 endpoint resolves', async () => {
  h = await startRuntime()
  const calls: string[] = []
  vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program: string, args: string[]) => {
    if (args[0] === 'api') {
      const path = String(args[1])
      calls.push(path)
      if (path === 'repos/acme/widgets') return JSON.stringify({ full_name: 'acme/widgets', default_branch: 'release/1.0' })
      if (path.endsWith('/commits/release%2F1.0')) return JSON.stringify({ sha: '7584257be844d9416cf69330fd4ba5dc9de76960' })
      return '[]'
    }
    if (args[0] === 'actions' && args[1] === 'run') return '[]'
    throw new Error(`unexpected command ${args[0] ?? ''}`)
  })
  await pollRound(h.runtime.context(gitcodeKind))
  expect(calls).toContain('repos/acme/widgets/commits/release%2F1.0')
})
