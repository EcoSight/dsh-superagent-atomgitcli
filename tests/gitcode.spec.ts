/** GitCode Source: Trigger translation, polling, channel, and kind. */
import { describe, expect, it, vi } from 'vitest'
import { Engine, key, type Assessor, type Executor, type Follow, type OutboundMessage, type Ticket, type Trigger } from '../src/core/index.ts'
import { gitcodeLink, sendGitcode } from '../src/sources/gitcode-channel.ts'
import { claimPull, observePull, pullOf, pullEndNotices, type Pull } from '../src/sources/gitcode-pull.ts'
import { SETUP_FIELDS } from '../src/deployment.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { apply, gitcodeKind, GitcodeConfigSchema, pollFailure, pollRound, watch } from '../src/sources/gitcode.ts'
import { KV } from '../src/kv.ts'
import { Store } from '../src/app/store.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testDeployment, testMachine } from './fixtures/deployment.ts'
import { SOURCE, branchCiTrigger, ciSummary, commentTrigger, gitcodeAddress, gitcodeChannel, gitcodeCommit, gitcodePage,
  issueTrigger, mentions, pullTrigger, threadId, type CiFailure, type GitcodeComment, type GitcodeIssue, type GitcodePull } from '../src/sources/gitcode-trigger.ts'

const REPO = 'infra-test/gctest1'
const agent = 'agent-bot'
const issue = (fields: Partial<GitcodeIssue> = {}): GitcodeIssue => ({ id: 1, number: '15', title: 'Fix the leak', state: 'open',
  body: '@agent-bot please fix', user: { login: 'alice' }, created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-01T10:00:00Z',
  html_url: `https://gitcode.com/${REPO}/issues/15`, ...fields })
const pull = (fields: Partial<GitcodePull> = {}): GitcodePull => ({ id: 2, number: '15', title: 'Fix', state: 'open', body: '',
  user: { login: 'bob' }, created_at: '2026-11-01T11:00:00Z', updated_at: '2026-11-01T11:00:00Z',
  html_url: `https://gitcode.com/${REPO}/merge_requests/15`, head: { ref: 'agent/t-1', sha: 'abc' }, base: { ref: 'main' }, ...fields })
const comment = (fields: Partial<GitcodeComment> = {}): GitcodeComment => ({ id: 99, body: '@agent-bot look at this',
  user: { login: 'alice' }, created_at: '2026-11-02T12:00:00Z', updated_at: '2026-11-02T12:00:00Z', ...fields })

describe('gitcode trigger translation', () => {
  it('builds an issue trigger with a stable id, a type-prefixed thread, and mention strength', () => {
    const trigger = issueTrigger(issue(), agent)
    expect(trigger.id).toBe(key('gitcode-issue', '15'))
    expect(trigger.source).toBe(SOURCE)
    expect(trigger.threads).toEqual([{ source: SOURCE, id: 'issue:15' }])
    expect(trigger.actor).toEqual({ source: SOURCE, id: 'alice' })
    expect(trigger.human).toBe(true)
    expect(trigger.addressed).toBe('mention')
    expect(trigger.text).toContain('Fix the leak')
    expect(trigger.channel).toEqual({ source: SOURCE, thread: 'gitcode:issue:15', address: { kind: 'issue', number: '15' } })
    expect(trigger.url).toBe(`https://gitcode.com/${REPO}/issues/15`)
    expect(trigger.meta).toMatchObject({ kind: 'issue', number: '15', title: 'Fix the leak' })
  })
  it('gives a pull request of the same number a distinct thread, and records its author', () => {
    const trigger = pullTrigger(pull(), agent)
    expect(trigger.threads).toEqual([{ source: SOURCE, id: 'pull:15' }])
    expect(trigger.channel?.address).toEqual({ kind: 'pull', number: '15' })
    expect(trigger.meta).toMatchObject({ kind: 'pull', number: '15', prAuthor: 'bob' })
    expect(trigger.human).toBe(true)
  })
  it('versions a comment trigger by updated_at so an edit is a new event', () => {
    const first = commentTrigger(comment(), { kind: 'issue', number: '15' }, agent)
    const edited = commentTrigger(comment({ updated_at: '2026-11-02T13:00:00Z' }), { kind: 'issue', number: '15' }, agent)
    expect(first.id).toBe(key('gitcode-comment', '99', '2026-11-02T12:00:00Z'))
    expect(edited.id).not.toBe(first.id)
    expect(first.threads).toEqual([{ source: SOURCE, id: 'issue:15' }])
    expect(first.meta).toMatchObject({ kind: 'issue', number: '15', commentId: 99 })
  })
  it('marks a sender as non-human only when it is the agent account, case-insensitively', () => {
    expect(commentTrigger(comment({ user: { login: 'AGENT-Bot' } }), { kind: 'issue', number: '15' }, agent).human).toBe(false)
    expect(commentTrigger(comment({ user: { login: 'bob' } }), { kind: 'issue', number: '15' }, agent).human).toBe(true)
  })
  it('renders an inline comment place header and discussion routing metadata', () => {
    const trigger = commentTrigger(comment({ diff_file: 'src/leak.ts', diff_position: 42, discussion_id: 'disc-1' }), { kind: 'pull', number: '15' }, agent)
    expect(trigger.text.startsWith('src/leak.ts:42')).toBe(true)
    expect(trigger.meta).toMatchObject({ kind: 'pull', number: '15', discussionId: 'disc-1', path: 'src/leak.ts', line: 42 })
  })
  it('matches mentions case-insensitively but not inside longer logins', () => {
    expect(mentions('hey @Agent-Bot!', agent)).toBe(true)
    expect(mentions('hey @agent-bot-2!', agent)).toBe(false)
    expect(mentions('plain text', agent)).toBe(false)
  })
  it('parses issue and pull addresses from web and API URLs of the watched repository only', () => {
    expect(gitcodeAddress(`https://gitcode.com/${REPO}/merge_requests/15`, REPO)).toEqual({ kind: 'pull', number: '15' })
    expect(gitcodeAddress(`https://api.gitcode.com/api/v5/repos/${REPO}/issues/15`, REPO)).toEqual({ kind: 'issue', number: '15' })
    expect(gitcodeAddress(`https://gitcode.com/${REPO}/pulls/15`, REPO)).toEqual({ kind: 'pull', number: '15' })
    expect(gitcodeAddress(`https://gitcode.com/${REPO}/issues/15`, 'other/repo')).toBeUndefined()
    expect(gitcodeAddress('https://gitcode.com/explore', REPO)).toBeUndefined()
  })
  it('routes a reply to a pull discussion through the discussion id', () => {
    const channel = gitcodeChannel('pull', 15, 'disc-1')
    expect(channel.thread).toBe('gitcode:pull:15')
    expect(channel.address).toEqual({ kind: 'pull', number: '15', discussionId: 'disc-1' })
  })
  it('links threads through the web URL forms', () => {
    expect(gitcodePage(REPO, 'issue', 15)).toBe(`https://gitcode.com/${REPO}/issues/15`)
    expect(gitcodePage(REPO, 'pull', 15)).toBe(`https://gitcode.com/${REPO}/merge_requests/15`)
    expect(threadId('issue', '15')).toBe('issue:15')
  })
})

describe('gitcode branch CI translation', () => {
  const sha = '7584257be844d9416cf69330fd4ba5dc9de76960'
  const run = { number: 3, id: '8a83a5149ae24b37a563b8fefa237297' }
  const failure: CiFailure = { workflow: 'CI', runNumber: 3, runId: run.id, jobs: [{ name: 'Check', id: '2f7f94a302c149e2964385b506f89aa3' }] }
  it('builds a senderless branch-CI trigger with a revision-numbered id and the ci thread', () => {
    const trigger = branchCiTrigger('main', sha, 1, run, 'summary text', gitcodeCommit(REPO, sha))
    expect(trigger.id).toBe(key('gitcode-ci', 'branch:main', '1'))
    expect(trigger.source).toBe(SOURCE)
    expect(trigger.threads).toEqual([{ source: SOURCE, id: 'ci:main' }])
    expect(trigger.actor).toEqual({ source: SOURCE, id: '' })
    expect(trigger.human).toBe(false)
    expect(trigger.addressed).toBeUndefined()
    expect(trigger.channel).toBeUndefined()
    expect(trigger.url).toBe(`https://gitcode.com/${REPO}/commits/detail/${sha}`)
    expect(trigger.meta).toMatchObject({ ci: true, branch: 'main', sha, revision: 1, runNumber: '3', runId: run.id })
    expect(trigger.text).toBe('summary text')
    expect(Date.parse(trigger.at)).toBeTruthy()
  })
  it('summarizes a failure with the run, the failed jobs, and how to read the logs', () => {
    const text = ciSummary(REPO, 'main', sha, [failure], [])
    expect(text).toContain('main')
    expect(text).toContain(sha.slice(0, 7))
    expect(text).toContain('CI')
    expect(text).toContain('run #3')
    expect(text).toContain('Check')
    expect(text).toContain(`gitcode/runs/${run.id}`)
    expect(text).toContain(`gc actions job log ${run.id} 2f7f94a302c149e2964385b506f89aa3 -R ${REPO}`)
  })
  it('gives each failing workflow its own log pointer, not only the first', () => {
    const lint: CiFailure = { workflow: 'Lint', runNumber: 4, runId: '9d1e2f3', jobs: [{ name: 'Lint', id: 'j9' }] }
    const text = ciSummary(REPO, 'main', sha, [failure, lint], [])
    expect(text).toContain(`gitcode/runs/${run.id}`)
    expect(text).toContain(`gc actions job log ${run.id} 2f7f94a302c149e2964385b506f89aa3 -R ${REPO}`)
    expect(text).toContain('gitcode/runs/9d1e2f3')
    expect(text).toContain('gc actions job log 9d1e2f3 j9 -R infra-test/gctest1')
  })
  it('summarizes a recovery by naming the previously failing jobs, without a log pointer', () => {
    const text = ciSummary(REPO, 'main', sha, [], ['Check'])
    expect(text).toContain(sha.slice(0, 7))
    expect(text).toContain('Check')
    expect(text).not.toContain('gc actions job log')
  })
  it('counts failing jobs by distinct name, the identity of the failure set', () => {
    const same: CiFailure = { workflow: 'Lint', runNumber: 4, runId: '9d1e2f3', jobs: [{ name: 'Check', id: 'j8' }] }
    const text = ciSummary(REPO, 'main', sha, [failure, same], [])
    expect(text).toContain('(1 failing jobs)')
    expect(text).not.toContain('(2 failing jobs)')
  })
  it('omits run metadata when no run exists at the head, instead of a dead resource id', () => {
    const trigger = branchCiTrigger('main', sha, 1, undefined, 'summary text', gitcodeCommit(REPO, sha))
    expect(trigger.meta).toMatchObject({ ci: true, branch: 'main', sha, revision: 1 })
    expect(trigger.meta).not.toHaveProperty('runNumber')
    expect(trigger.meta).not.toHaveProperty('runId')
  })
})

describe('gitcode deployment fields', () => {
  it('registers its setup fields and the mandatory deployment account', () => {
    expect(SETUP_FIELDS.gitcode).toEqual(['repository', 'cli'])
    const deployment = testDeployment({ gitcode: { cli: '/bin/gc-agent', login: 'agent-bot', repository: 'a/b', email: 'agent-bot@example.invalid' } })
    expect(deployment.gitcode.login).toBe('agent-bot')
    expect(deployment.repository).toBe('acme/widgets')
  })
})
function host(config: Record<string, unknown> = { observeIssues: true, observePulls: true }) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'gitcode-')), 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({ sources: { gitcode: { enabled: true, config: { observeCi: false, ...config } } },
    policy: { sources: { gitcode: { allowed: [{ id: 'alice' }] } } } }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(gitcodeKind)
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: (): void => {}, status: () => undefined, withdraw: (): void => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor, outbox })
  const deployment = testDeployment({ gitcode: { cli: '/bin/gc-agent', login: 'agent-bot', repository: 'infra-test/gctest1', email: 'agent-bot@example.invalid' } })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const parts: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources,
    deployment, ready: Promise.resolve(), configured: () => true, receive }
  return { store, engine, commands, receive, executor, health: board.all, deployment, ctx: sourceContextOf(parts, gitcodeKind) }
}
/** Mocks the gc CLI: routes map a path (without the repos/<owner>/<repo>/ prefix and query) to its JSON answer or a throwing function. */
function gc(h: ReturnType<typeof host>, routes: Record<string, unknown>): string[] {
  const reads: string[] = []
  vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
  vi.spyOn(h.commands, 'run').mockImplementation(async (_program: string, args: string[]) => {
    reads.push(String(args[1]))
    const path = String(args[1]).replace(/^repos\/infra-test\/gctest1\//, '').split('?')[0]!
    if (!(path in routes)) throw new Error(`unmocked path: ${path}`)
    const route = routes[path]
    const value: unknown = typeof route === 'function' ? (route as () => unknown)() : route
    if (value instanceof Error) throw value
    return JSON.stringify(value)
  })
  return reads
}
/** A timestamp safely after the round starts, so the switch-on freshness rule keeps the item. */
const future = (): string => new Date(Date.now() + 60_000).toISOString()
const issueItem = (at = future(), login = 'alice'): Record<string, unknown> => ({ id: 1, number: '15', title: 'Fix the leak', state: 'open',
  body: 'please fix', user: { login }, created_at: at, updated_at: at,
  html_url: 'https://gitcode.com/infra-test/gctest1/issues/15' })
const pullItem = (at = future(), login = 'bob'): Record<string, unknown> => ({ id: 2, number: 15, title: 'Fix', state: 'open', body: '',
  user: { login }, created_at: at, updated_at: at,
  html_url: 'https://gitcode.com/infra-test/gctest1/merge_requests/15' })
const commentItem = (at = future(), login = 'alice'): Record<string, unknown> => ({ id: 99, body: 'look at this',
  user: { login }, created_at: at, updated_at: at, target: { issue: { id: 1, title: 'T', number: 1 } } })
const sinceOf = (h: ReturnType<typeof host>): string | undefined => h.store.get(KV.gitcode.stream('issues'))?.since


const quiet = { observeIssues: false, observePulls: false, observeComments: false }
const thread = (h: ReturnType<typeof host>, id: string, meta: Record<string, unknown> = {}): void => {
  h.store.threads.save({ key: `gitcode:${id}`, ref: { source: SOURCE, id }, createdAt: new Date(Date.now() - 3600_000).toISOString(),
    subscriptions: ['ticket'], correlated: [], pending: [], meta })
}

describe('gitcode repository streams', () => {
  it('stores fresh issues, pulls and comments once, and advances every stream cursor', async () => {
    const h = host()
    const stamp = future()
    gc(h, { issues: [issueItem(stamp)], pulls: [pullItem(stamp)], 'issues/comments': [commentItem(stamp)], 'pulls/15/comments': [] })
    await pollRound(h.ctx)
    expect(h.store.triggers.get(key('gitcode-issue', '15'))).toBeDefined()
    expect(h.store.triggers.get(key('gitcode-pull', '15'))).toBeDefined()
    expect(h.store.triggers.get(key('gitcode-comment', '99', stamp))).toBeDefined()
    expect(sinceOf(h)).toBeDefined()
    await pollRound(h.ctx)
    expect(await h.receive.mock.results.at(-1)!.value).toBe('duplicate')
    h.store.close()
  })
  it('receives a mention from a PR conversation: the comments stream walks the pulls active since the cursor', async () => {
    const h = host({ observeIssues: false, observePulls: false, observeComments: true })
    const stamp = future()
    const reads = gc(h, { issues: [], pulls: [pullItem(stamp)], 'issues/comments': [],
      'pulls/15/comments': [{ id: 201, body: '@agent-bot review this', user: { login: 'alice' }, created_at: stamp, updated_at: stamp }] })
    await pollRound(h.ctx)
    expect(h.receive).toHaveBeenCalledTimes(1)
    const trigger = h.receive.mock.calls[0]![0] as Trigger
    expect(trigger.threads).toEqual([{ source: SOURCE, id: 'pull:15' }])
    expect(trigger.addressed).toBe('mention')
    expect(reads.filter(read => read.includes('pulls/15/comments'))).toHaveLength(1)
    h.store.close()
  })
  it('skips the agent account\'s own PR conversation comments, whatever their case', async () => {
    const h = host({ observeIssues: false, observePulls: false, observeComments: true })
    const stamp = future()
    gc(h, { issues: [], pulls: [pullItem(stamp)], 'issues/comments': [],
      'pulls/15/comments': [{ id: 202, body: '@agent-bot review this', user: { login: 'AGENT-Bot' }, created_at: stamp, updated_at: stamp }] })
    await pollRound(h.ctx)
    expect(h.receive).not.toHaveBeenCalled()
    h.store.close()
  })
  it('walks no pull conversation whose pull was not active since the cursor', async () => {
    const h = host({ observeIssues: false, observePulls: false, observeComments: true })
    const stale = new Date(Date.now() - 3600_000).toISOString()
    const reads = gc(h, { issues: [], pulls: [pullItem(stale)], 'issues/comments': [], 'pulls/15/comments': [] })
    await pollRound(h.ctx)
    expect(reads.some(read => read.includes('pulls/15/comments'))).toBe(false)
    h.store.close()
  })
  it('receives an inline comment from the diff view, whose diff_position is an object', async () => {
    const h = host({ observeIssues: false, observePulls: false, observeComments: true })
    const stamp = future()
    gc(h, { issues: [], pulls: [pullItem(stamp)], 'issues/comments': [],
      'pulls/15/comments': [{ id: 203, body: '@agent-bot review this', user: { login: 'alice' }, created_at: stamp, updated_at: stamp,
        comment_type: 'diff_comment', resolved: false, discussion_id: 'd9',
        diff_position: { start_new_line: 507, end_new_line: 507, position_type: 'text' } }] })
    await pollRound(h.ctx)
    expect(h.receive).toHaveBeenCalledTimes(1)
    const trigger = h.receive.mock.calls[0]![0] as Trigger
    // The diff-view form carries no diff_file: the body is the whole text, and no path/line metadata is invented.
    expect(trigger.text).toBe('@agent-bot review this')
    expect(trigger.meta).not.toHaveProperty('path')
    expect(trigger.meta).not.toHaveProperty('line')
    h.store.close()
  })
  it('counts own-account messages in the health detail for 24 hours, answering "why no response"', async () => {
    const h = host({ observeIssues: false, observePulls: false, observeComments: true })
    const stamp = future()
    gc(h, { issues: [], pulls: [pullItem(stamp)], 'issues/comments': [commentItem(stamp, 'Agent-Bot')],
      'pulls/15/comments': [{ id: 204, body: '@agent-bot review this', user: { login: 'agent-bot' }, created_at: stamp, updated_at: stamp }] })
    await pollRound(h.ctx)
    expect(h.health[SOURCE]?.detail).toContain('2 own-account messages skipped in 24h')
    // The count outlives the round that skipped them: a quiet round still reports it.
    gc(h, { issues: [], pulls: [], 'issues/comments': [], 'pulls/15/comments': [] })
    await pollRound(h.ctx)
    expect(h.health[SOURCE]?.detail).toContain('2 own-account messages skipped in 24h')
    h.store.close()
  })
  it('counts a re-read own-account message once, not once per round', async () => {
    const h = host({ observeIssues: false, observePulls: false, observeComments: true })
    const stamp = future()
    const routes = { issues: [], pulls: [pullItem(stamp)], 'issues/comments': [],
      'pulls/15/comments': [{ id: 205, body: 'done', user: { login: 'agent-bot' }, created_at: stamp, updated_at: stamp }] }
    gc(h, routes)
    await pollRound(h.ctx)
    expect(h.health[SOURCE]?.detail).toContain('1 own-account messages skipped in 24h')
    // The pull stays active and its conversation is re-read: the same message must not count twice.
    gc(h, routes)
    await pollRound(h.ctx)
    expect(h.health[SOURCE]?.detail).toContain('1 own-account messages skipped in 24h')
    h.store.close()
  })
  it('starts a fresh own-account count each day', async () => {
    const h = host({ observeIssues: false, observePulls: false, observeComments: true })
    h.ctx.state.set(KV.gitcode.ownSkips, { date: '2000-01-01', count: 99 })
    const stamp = future()
    gc(h, { issues: [], pulls: [], 'issues/comments': [commentItem(stamp, 'Agent-Bot')], 'pulls/15/comments': [] })
    await pollRound(h.ctx)
    expect(h.health[SOURCE]?.detail).toContain('1 own-account messages skipped in 24h')
    h.store.close()
  })
  it('sends a timezone-aware, URL-encoded since filter on every stream query', async () => {
    const h = host()
    const reads = gc(h, { issues: [], pulls: [], 'issues/comments': [] })
    await pollRound(h.ctx)
    const queries = reads.filter(read => read.includes('direction=desc'))
    expect(queries.length).toBeGreaterThan(0)
    for (const query of queries) expect(query).toMatch(/since=\d{4}-\d{2}-\d{2}T\d{2}%3A\d{2}%3A\d{2}\.\d{3}Z/)
    h.store.close()
  })
  it('skips the agent account\'s own items, whatever their case', async () => {
    const h = host()
    gc(h, { issues: [issueItem(future(), 'AGENT-Bot')], pulls: [pullItem(future(), 'agent-BOT')], 'issues/comments': [commentItem(future(), 'Agent-Bot')], 'pulls/15/comments': [] })
    await pollRound(h.ctx)
    expect(h.receive).not.toHaveBeenCalled()
    h.store.close()
  })
  it('skips unreadable items without failing the round', async () => {
    const h = host()
    gc(h, { issues: [{ id: 'broken' }, issueItem()], pulls: [pullItem()], 'issues/comments': [commentItem()], 'pulls/15/comments': [] })
    await pollRound(h.ctx)
    expect(h.store.triggers.get(key('gitcode-issue', '15'))).toBeDefined()
    expect(sinceOf(h)).toBeDefined()
    h.store.close()
  })
  it('reads no stream and moves no cursor while the round is stopped', async () => {
    const h = host()
    const reads = gc(h, { issues: [issueItem()], pulls: [pullItem()], 'issues/comments': [commentItem()] })
    const controller = new AbortController()
    controller.abort()
    await pollRound(h.ctx, controller.signal)
    expect(reads).toEqual([])
    expect(sinceOf(h)).toBeUndefined()
    h.store.close()
  })
  it('keeps a cursor when a round fails mid-stream, and a replay after the failure stores nothing twice', async () => {
    const h = host()
    let pages = 0
    gc(h, { issues: () => { if (++pages > 1) throw new Error('page 2 exploded'); return new Array(100).fill(issueItem()) },
      pulls: [pullItem()], 'issues/comments': [commentItem()] })
    await expect(pollRound(h.ctx)).rejects.toThrow('GitCode')
    expect(sinceOf(h)).toBeUndefined()
    vi.spyOn(h.commands, 'run').mockImplementation(async () => JSON.stringify([issueItem()]))
    await pollRound(h.ctx)
    expect(h.store.triggers.get(key('gitcode-issue', '15'))).toBeDefined()
    h.store.close()
  })
  it('reports an error health only once the failure threshold is reached', () => {
    expect(pollFailure(2, 3, new Error('network'))).toBeUndefined()
    expect(pollFailure(3, 3, new Error('network'))).toMatchObject({ state: 'error', code: 'pollFailures' })
  })
})

describe('gitcode subscribed threads', () => {

  it('delivers a subscribed issue thread\'s new comments and advances its cursor', async () => {
    const h = host(quiet)
    thread(h, 'issue:30', { isPr: false, title: 'Known', url: 'https://gitcode.com/infra-test/gctest1/issues/30' })
    const stamp = future()
    gc(h, { 'issues/30/comments': [commentItem(stamp)] })
    await pollRound(h.ctx)
    expect(h.store.triggers.get(key('gitcode-comment', '99', stamp))).toBeDefined()
    expect(h.store.get(KV.gitcode.cursor('issue:30'))).toBeDefined()
    h.store.close()
  })
  it('repairs a pull thread\'s metadata once, then reads its comments', async () => {
    const h = host(quiet)
    thread(h, 'pull:11')
    const stamp = future()
    gc(h, { 'pulls/11': { ...pullItem(stamp), number: 11, html_url: 'https://gitcode.com/infra-test/gctest1/merge_requests/11' },
      'pulls/11/comments': [commentItem(stamp)] })
    await pollRound(h.ctx)
    expect(h.store.threads.get('gitcode:pull:11')?.meta).toMatchObject({ isPr: true, title: 'Fix', number: '11' })
    expect(h.store.triggers.get(key('gitcode-comment', '99', stamp))).toBeDefined()
    h.store.close()
  })
  it('records a thread read failure as pollError without failing the round', async () => {
    const h = host(quiet)
    thread(h, 'issue:31', { isPr: false, title: 'Known', url: 'x' })
    gc(h, { 'issues/31/comments': () => { throw new CliError('Issue Not Found (404)', 404) } })
    await expect(pollRound(h.ctx)).resolves.toBeGreaterThanOrEqual(60)
    expect(h.store.threads.get('gitcode:issue:31')?.meta.pollError).toContain('404')
    h.store.close()
  })
  it('stops cleanly between threads when the round is aborted', async () => {
    const h = host(quiet)
    thread(h, 'issue:30', { isPr: false, title: 'A', url: 'x' })
    thread(h, 'issue:32', { isPr: false, title: 'B', url: 'x' })
    const controller = new AbortController()
    const reads = gc(h, { 'issues/30/comments': () => { controller.abort(); return [commentItem()] },
      'issues/32/comments': [commentItem()] })
    await pollRound(h.ctx, controller.signal)
    expect(reads.some(read => read.includes('issues/32/comments'))).toBe(false)
    h.store.close()
  })
})

  it('reads a subscribed default-branch CI thread as no issue or pull, and keeps no poll error on it', async () => {
    const h = host(quiet)
    const reads = gc(h, {})
    thread(h, 'ci:main')
    await pollRound(h.ctx)
    expect(h.store.threads.get('gitcode:ci:main')?.meta).not.toHaveProperty('pollError')
    expect(reads).toEqual([])
  })

describe('gitcode channel', () => {
  /** A Commands instance bound to a GitCode account, recording every argv it runs. */
  function channelHost(answer: () => string) {
    const deployment = testDeployment({ gitcode: { cli: '/bin/gc-agent', login: 'agent-bot', repository: 'infra-test/gctest1', email: 'agent-bot@example.invalid' } })
    const commands = new Commands(() => deployment, {}, new AbortController().signal)
    const calls: string[][] = []
    vi.spyOn(commands, 'run').mockImplementation(async (_program: string, args: string[]) => {
      calls.push(args)
      const value = answer()
      if (value.startsWith('!')) throw new CliError(value.slice(1), Number(/(\d{3})/.exec(value)?.[1] ?? 0))
      return value
    })
    return { commands, calls }
  }
  const message = (kind: 'issue' | 'pull', number: string, discussionId?: string): OutboundMessage =>
    ({ id: 'm1', channel: gitcodeChannel(kind, number, discussionId), text: 'done', kind: 'reply', ticketId: 't1' })

  it('posts an issue comment once, with the idempotency marker in the body', async () => {
    const h = channelHost(() => '[]')
    await expect(sendGitcode(h, message('issue', '30'))).resolves.toBe('sent')
    expect(h.calls[0]).toEqual(['issue', 'comments', '30', '-R', 'infra-test/gctest1', '--json', '--no-interactive', '--no-update-check'])
    expect(h.calls[1]).toContain('issue')
    expect(h.calls[1]).toContain('comment')
    expect(h.calls[1]).toContain('done\n\n<!-- dsh-superagent:m1 -->')
    expect(h.calls.length).toBe(2)
  })
  it('reports sent without posting again when a retry finds its marker', async () => {
    const h = channelHost(() => JSON.stringify([{ body: 'done\n\n<!-- dsh-superagent:m1 -->' }]))
    await expect(sendGitcode(h, message('issue', '30'))).resolves.toBe('sent')
    expect(h.calls.length).toBe(1)
  })
  it('routes a pull conversation to pr comment; a discussion reply also posts a comment (v5 reply writes are unreadable)', async () => {
    const h = channelHost(() => '[]')
    await sendGitcode(h, message('pull', '11'))
    expect(h.calls[1]).toContain('pr')
    expect(h.calls[1]).toContain('comment')
    // `pulls/<n>/discussions/<id>/comments` is POST-only on v5 and its replies appear in no GET, so a reply posted
    // there could neither be deduplicated on retry nor received by polling. The discussion address posts a top-level
    // comment instead, exactly like sendGithub's fallback when a review thread's root is gone.
    const reply = channelHost(() => '[]')
    await sendGitcode(reply, message('pull', '11', 'disc-1'))
    expect(reply.calls[1]).toEqual(['pr', 'comment', '11', '--body', 'done\n\n<!-- dsh-superagent:m1 -->',
      '-R', 'infra-test/gctest1', '--no-interactive', '--no-update-check'])
  })
  it('answers gone only for a 404 and rethrows other failures', async () => {
    const gone = channelHost(() => '!404 Issue Not Found')
    await expect(sendGitcode(gone, message('issue', '31'))).resolves.toBe('gone')
    const broken = channelHost(() => '!500 Server Error')
    await expect(sendGitcode(broken, message('issue', '31'))).rejects.toThrow('500')
  })
  it('links threads through the GitCode repository, and names review discussions', () => {
    const links = { gitcode: { cli: '/bin/gc-agent', login: 'agent-bot', repository: 'infra-test/gctest1', email: 'agent-bot@example.invalid' } }
    expect(gitcodeLink({ kind: 'issue', number: '30' }, links)).toMatchObject({ url: 'https://gitcode.com/infra-test/gctest1/issues/30' })
    expect(gitcodeLink({ kind: 'pull', number: '11', discussionId: 'disc-1' }, links)).toMatchObject({ url: 'https://gitcode.com/infra-test/gctest1/merge_requests/11' })
    expect(gitcodeLink({ kind: 'pull', number: '11' }, {}).url).toBe('')
  })
})

describe('gitcode kind assembly', () => {
  it('scopes a comment to the comments row and an item to its own row', () => {
    const config = GitcodeConfigSchema.parse({})
    const scope = gitcodeKind.scope!
    expect(scope({ meta: { kind: 'issue' } }, config)).toEqual({ listened: true, observed: false, row: 'issues' })
    expect(scope({ meta: { kind: 'pull' } }, config)).toEqual({ listened: true, observed: false, row: 'pulls' })
    expect(scope({ meta: { kind: 'issue', commentId: 99 } }, config)).toEqual({ listened: true, observed: true, row: 'comments' })
    const observing = GitcodeConfigSchema.parse({ observeIssues: true })
    expect(scope({ meta: { kind: 'issue' } }, observing)).toEqual({ listened: true, observed: true, row: 'issues' })
  })
  it('scopes a branch-CI event to the ci row, following the observeCi switch', () => {
    const scope = gitcodeKind.scope!
    expect(scope({ meta: { ci: true, branch: 'main' } }, GitcodeConfigSchema.parse({}))).toEqual({ listened: true, observed: true, row: 'ci' })
    expect(scope({ meta: { ci: true, branch: 'main' } }, GitcodeConfigSchema.parse({ observeCi: false }))).toEqual({ listened: true, observed: false, row: 'ci' })
  })
  it('leaves a PR\'s own CI unscoped even when it carries the pull kind', () => {
    const scope = gitcodeKind.scope!
    expect(scope({ meta: { ci: true, kind: 'pull', number: 9 } }, GitcodeConfigSchema.parse({ observePulls: true })))
      .toEqual({ listened: true, observed: false })
  })
  it('offers the admission rows with cells following the observe switches, CI last', () => {
    const rows = gitcodeKind.policy!.rows!(GitcodeConfigSchema.parse({}))
    expect(rows.map(row => row.id)).toEqual(['issues', 'pulls', 'comments', 'ci'])
    expect(rows[2]).toMatchObject({ id: 'comments', cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } })
    expect(rows[0]).toMatchObject({ cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } })
    // CI has no sender: only the unlisted unaddressed cell applies, displayed as received while the switch is on.
    expect(rows[3]).toMatchObject({ id: 'ci', note: { zh: '接收' }, cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: true } })
    expect(gitcodeKind.policy!.rows!(GitcodeConfigSchema.parse({ observeCi: false }))[3]).toMatchObject({ note: { zh: '不接收' }, cells: { unlistedUnaddressed: false } })
  })
  it('observes the default branch CI by default and registers the switch', () => {
    expect(GitcodeConfigSchema.parse({}).observeCi).toBe(true)
    expect(gitcodeKind.fields.map(field => field.key)).toContain('observeCi')
  })
  it('finds both threads of a number reference, and exact threads from URLs', () => {
    expect(gitcodeKind.find!('#12')).toEqual({ threads: ['gitcode:issue:12', 'gitcode:pull:12'], terms: [] })
    expect(gitcodeKind.find!('https://gitcode.com/infra-test/gctest1/merge_requests/12')).toEqual({ threads: ['gitcode:pull:12'], terms: [] })
    expect(gitcodeKind.find!('unrelated')).toEqual({ threads: [], terms: [] })
  })
  it('names the resolved account as the cli fact', () => {
    expect(gitcodeKind.facts!(testDeployment({ gitcode: { cli: '/bin/gc-agent', login: 'agent-bot', repository: 'a/b', email: 'agent-bot@example.invalid' } })).cli)
      .toMatchObject({ zh: expect.stringContaining('agent-bot') })
    expect(gitcodeKind.facts!(testDeployment({ gitcode: undefined }))).toEqual({})
  })
  it('reports setupPending and reads nothing while setup has not resolved', async () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'gitcode-')), 'db.sqlite'))
    const board = new HealthBoard()
    const sources = new SourceRegistry(() => SettingsSchema.parse({ sources: { gitcode: { enabled: true, config: {} } } }), board)
    sources.register(gitcodeKind)
    const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
    const read = vi.spyOn(commands, 'run')
    const parts: SourceContextDeps = { store, engine: { receive: (): void => {} } as never, outbox: { send: (): void => {} }, commands, sources,
      deployment: testDeployment(), ready: Promise.resolve(), configured: () => false, receive: (): 'stored' => 'stored' }
    await watch(sourceContextOf(parts, gitcodeKind), new AbortController().signal)
    expect(board.all[SOURCE]).toMatchObject({ state: 'paused', code: 'setupPending' })
    expect(read).not.toHaveBeenCalled()
    store.close()
  })
  it('registers the kind through the plugin entry and unregisters it on disposal', async () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'gitcode-')), 'db.sqlite'))
    const sources = new SourceRegistry(() => SettingsSchema.parse({}), new HealthBoard())
    const parts: SourceContextDeps = { store, engine: { receive: (): void => {} } as never, outbox: { send: (): void => {} },
      commands: new Commands(() => testDeployment(), {}, new AbortController().signal), sources, deployment: testDeployment(),
      ready: Promise.resolve(), configured: () => false, receive: (): 'stored' => 'stored' }
    const disposers: (() => unknown)[] = []
    const context = { orchestrator: { sources, context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf(parts, kind) },
      effect: (effect: () => () => unknown): (() => unknown) => { const dispose = effect(); disposers.push(dispose); return dispose } } as never
    apply(context)
    expect(sources.kind(SOURCE)).toBeDefined()
    for (const dispose of disposers) await dispose()
    expect(sources.kind(SOURCE)).toBeUndefined()
    store.close()
  })
})

describe('gitcode M1 (mock level)', () => {
  it('takes an allowed sender\'s mention through the gate as an explicit candidate', async () => {
    const h = host({ observeComments: true })
    const stamp = future()
    gc(h, { pulls: [], 'issues/comments': [{ ...commentItem(stamp), body: '@agent-bot please fix the leak' }], 'pulls/15/comments': [] })
    await pollRound(h.ctx)
    const id = key('gitcode-comment', '99', stamp)
    expect(h.store.triggers.get(id)).toBeDefined()
    expect(h.store.threads.get('gitcode:issue:1')).toBeDefined()
    expect(h.engine.candidate(id)?.strength).toBe('explicit')
    h.store.close()
  })
})

describe('gitcode account problem visibility', () => {
  it('reports the account problem as a paused health while setup holds it, instead of sourceOff', async () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'gitcode-')), 'db.sqlite'))
    store.saveSettings(SettingsSchema.parse({ sources: { gitcode: { enabled: true, config: {} } } }))
    const board = new HealthBoard()
    const sources = new SourceRegistry(() => store.settings(), board)
    sources.register(gitcodeKind)
    const parts: SourceContextDeps = { store, engine: { receive: (): void => {} } as never, outbox: { send: (): void => {} },
      commands: new Commands(() => testDeployment({ gitcode: undefined }), {}, new AbortController().signal), sources, deployment: testDeployment({ gitcode: undefined }),
      ready: Promise.resolve(), configured: () => true, receive: (): 'stored' => 'stored',
      setupProblem: { place: 'gitcode', code: 'gitcodeCliFailed', values: {}, detail: 'The agent GitCode CLI does not work.' } }
    await pollRound(sourceContextOf(parts, gitcodeKind))
    expect(board.all[SOURCE]).toMatchObject({ state: 'paused', detail: 'The agent GitCode CLI does not work.' })
    store.close()
  })
})

describe('gitcode minor fixes', () => {
  it('reads no path of a stream that is off, and clears its cursor entry', async () => {
    const h = host({ observeIssues: false, observePulls: true })
    const reads = gc(h, { pulls: [pullItem()], 'issues/comments': [commentItem()], 'pulls/15/comments': [] })
    await pollRound(h.ctx)
    expect(reads.some(read => read.includes('issues?'))).toBe(false)
    expect(h.store.get(KV.gitcode.stream('issues'))).toBeUndefined()
    h.store.close()
  })
  it('counts a persistent non-404 thread failure toward the error threshold while recording pollError', async () => {
    const h = host(quiet)
    thread(h, 'issue:41', { isPr: false, title: 'A', url: 'x' })
    gc(h, { 'issues/41/comments': () => { throw new CliError('HTTP 500: boom', 500) } })
    await expect(pollRound(h.ctx)).rejects.toThrow('GitCode reads failed')
    expect(h.store.threads.get('gitcode:issue:41')?.meta.pollError).toContain('500')
    h.store.close()
  })
})

const lifecyclePull = (number: number): Record<string, unknown> => ({ id: 2, number: String(number), title: 'Fix', state: 'open',
  html_url: `https://gitcode.com/infra-test/gctest1/merge_requests/${number}`, user: { login: 'carol' },
  head: { sha: 'abc', ref: 'fix', repo: { full_name: 'infra-test/gctest1' } }, base: { ref: 'main' } })
const baseTicketOf = (id: string, name: string, follows: Follow[] = []): Ticket =>
  ({ id, title: id, decisionId: `d-${id}`, mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' },
    actor: { source: SOURCE, id: 'alice' }, scope: '' },
    channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1', messageId: 'om_1' } }],
    assignments: [{ id: 'a', state: 'running', createdAt: '' }], inputs: [], undelivered: [], follows,
    createdAt: '', updatedAt: '', execution: { name, directory: `/w/${name}`, assignment: '' }, origin: { triggerId: `source-${id}`, triggerIds: [] } })

describe('gitcode pull binding', () => {
  const execution = (name: string) => ({ name, directory: `/w/${name}`, assignment: '' })
  const openPull = (number: number): Pull => ({ id: 2, number: String(number), title: 'Fix', state: 'open',
    html_url: `https://gitcode.com/infra-test/gctest1/merge_requests/${number}`, user: { login: 'carol' },
    head: { sha: 'abc', ref: 'fix', repo: { full_name: 'infra-test/gctest1' } }, base: { ref: 'main' } })
  const agentsPull = (number: number, ref: string): Pull =>
    ({ ...openPull(number), user: { login: 'agent-bot' }, head: { sha: 'abc', ref, repo: { full_name: 'infra-test/gctest1' } } })
  const endedPull = (number: number, at: string, merged = true): Pull =>
    ({ ...openPull(number), state: merged ? 'merged' : 'closed', ...merged ? { merged_at: at } : { closed_at: at } })
  const baseTicket = (id: string, name: string, follows: Follow[] = []): Ticket =>
    ({ id, title: id, decisionId: `d-${id}`, mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' },
      actor: { source: SOURCE, id: 'alice' }, scope: '' },
      channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1', messageId: 'om_1' } }],
      assignments: [{ id: 'a', state: 'running', createdAt: '' }], inputs: [], undelivered: [], follows,
      createdAt: '', updatedAt: '', execution: execution(name), origin: { triggerId: `source-${id}`, triggerIds: [] } })

  it('claims an agent PR from the ticket branch, and refuses foreign PRs and other owners', () => {
    const h = host(quiet)
    h.store.tickets.save(baseTicket('t1', 'fix-1'))
    expect(claimPull(h.ctx, 't1', agentsPull(21, 'agent/fix-1'))).toBeUndefined()
    expect(h.store.threads.get('gitcode:pull:21')?.subscriptions).toEqual(['t1'])
    expect(pullOf(h.store.tickets.get('t1')!)).toBe(21)
    // Another author, or a head from another repository, is not this ticket's PR.
    expect(claimPull(h.ctx, 't1', openPull(22))).toMatch(/PR does not belong to this ticket/)
    expect(claimPull(h.ctx, 't1', { ...agentsPull(23, 'agent/fix-1'), head: { sha: 'abc', ref: 'agent/fix-1', repo: { full_name: 'elsewhere/repo' } } }))
      .toMatch(/PR does not belong to this ticket/)
    // A branch PR binds at most one open ticket.
    h.store.tickets.save(baseTicket('t2', 'fix-1'))
    expect(claimPull(h.ctx, 't2', agentsPull(24, 'agent/fix-1'))).toBeUndefined()
    h.store.tickets.save(baseTicket('t3', 'fix-1'))
    expect(claimPull(h.ctx, 't3', agentsPull(24, 'agent/fix-1'))).toMatch(/already belongs to another active ticket/)
    h.store.close()
  })
  it('claims the origin pull request of a ticket that started on a pull request', () => {
    const h = host(quiet)
    const origin = pullTrigger({ id: 2, number: '15', title: 'Fix', state: 'open', body: '', user: { login: 'carol' },
      html_url: 'https://gitcode.com/infra-test/gctest1/merge_requests/15' }, 'agent-bot')
    h.store.triggers.save(origin)
    h.store.tickets.save({ ...baseTicket('t4', 'other'), origin: { triggerId: origin.id, triggerIds: [origin.id] } })
    expect(claimPull(h.ctx, 't4', openPull(15))).toBeUndefined()
    expect(pullOf(h.store.tickets.get('t4')!)).toBe(15)
    h.store.close()
  })
  it('binds an observed agent PR to the unique live ticket on its branch, and ends tickets on merge', async () => {
    const h = host(quiet)
    h.store.tickets.save(baseTicket('t1', 'one'))
    await observePull(h.ctx, agentsPull(9, 'agent/one'))
    expect(pullOf(h.store.tickets.get('t1')!)).toBe(9)
    expect(h.store.threads.get('gitcode:pull:9')?.subscriptions).toEqual(['t1'])
    // A ticket that follows a PR moves to another only by its Executor's report.
    await observePull(h.ctx, agentsPull(10, 'agent/one'))
    expect(pullOf(h.store.tickets.get('t1')!)).toBe(9)
    expect(await observePull(h.ctx, endedPull(9, '2026-09-02T00:00:00Z'))).toBe(true)
    expect(h.store.tickets.get('t1')).toMatchObject({ ended: { by: 'executor', outcome: 'merged', at: '2026-09-02T00:00:00.000Z' } })
    expect(h.executor.stop).toHaveBeenCalledOnce()
    expect(await observePull(h.ctx, endedPull(9, '2026-09-02T00:00:00Z', false))).toBe(true)
    expect(h.store.tickets.get('t1')).toMatchObject({ ended: { outcome: 'merged' } })
    h.store.close()
  })
  it('keeps a ticket working on its other open PR when one of its PRs merges', async () => {
    const h = host(quiet)
    h.store.tickets.save(baseTicket('t3', 'fix-3'))
    expect(claimPull(h.ctx, 't3', agentsPull(21, 'agent/fix-3'))).toBeUndefined()
    expect(claimPull(h.ctx, 't3', agentsPull(22, 'agent/fix-3'))).toBeUndefined()
    expect(await observePull(h.ctx, endedPull(22, '2026-09-02T00:00:00Z'))).toBe(true)
    expect(h.store.tickets.get('t3')).toMatchObject({ follows: [{ thread: 'gitcode:pull:21', own: true },
      { thread: 'gitcode:pull:22', own: true, closed: { at: '2026-09-02T00:00:00.000Z', outcome: 'merged' } }] })
    expect(h.store.tickets.get('t3')).not.toHaveProperty('ended')
    expect(pullOf(h.store.tickets.get('t3')!)).toBe(21)
    expect(h.executor.stop).not.toHaveBeenCalled()
    h.store.close()
  })
  it('notifies a merged ticket once, outside the GitCode channel, with the pull request page', () => {
    const h = host(quiet)
    const ticket: Ticket = { ...baseTicket('t1', 'one'), ended: { by: 'executor', outcome: 'merged', at: '2026-09-02T00:00:00Z' },
      follows: [{ thread: 'gitcode:pull:9', own: true, closed: { at: '2026-09-02T00:00:00Z', outcome: 'merged' } }] }
    const notices = pullEndNotices(ticket, '修一下标题', 'infra-test/gctest1')
    expect(notices.map(notice => notice.id)).toEqual([key('pr-terminal', '9', 'feishu', JSON.stringify({ chatId: 'oc_1', messageId: 'om_1' }), 'merged')])
    expect(notices[0]).toMatchObject({ kind: 'notice', text: expect.stringContaining('https://gitcode.com/infra-test/gctest1/merge_requests/9') })
    expect(notices[0]!.text).toContain('已合并')
    h.store.close()
  })
})

describe('gitcode execution environment', () => {
  const deployment = testDeployment()
  const pull = pullTrigger({ id: 2, number: '15', title: 'Fix', state: 'open', body: '', user: { login: 'carol' },
    html_url: 'https://gitcode.com/acme/widgets/merge_requests/15' }, 'agent-bot')
  const issueTriggerValue = issueTrigger({ id: 1, number: '15', title: 'Fix the leak', state: 'open', body: 'x', user: { login: 'alice' },
    created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-01T10:00:00Z', html_url: 'https://gitcode.com/acme/widgets/issues/15' }, 'agent-bot')
  const feishuTrigger = { threads: [{ source: 'feishu', id: 'oc_1:om_1' }], meta: {} } as unknown as Trigger
  it('names the pull of a pull trigger through the merge-requests head ref', () => {
    const values = gitcodeKind.environment!.values({ deployment, config: GitcodeConfigSchema.parse({}), trigger: pull })
    expect(values).toMatchObject({ DSH_SUPERAGENT_GITCODE_REPOSITORY: 'acme/widgets', DSH_SUPERAGENT_GITCODE_ACCOUNT: 'agent-bot',
      DSH_SUPERAGENT_GITCODE_COMMIT_EMAIL: 'agent-bot@example.invalid', DSH_SUPERAGENT_GITCODE_NUMBER: '15',
      DSH_SUPERAGENT_GITCODE_PR_HEAD: 'refs/merge-requests/15/head' })
  })
  it('names an issue trigger without a pull head, and empties the ticket fields off-Source', () => {
    expect(gitcodeKind.environment!.values({ deployment, config: GitcodeConfigSchema.parse({}), trigger: issueTriggerValue }))
      .toMatchObject({ DSH_SUPERAGENT_GITCODE_NUMBER: '15', DSH_SUPERAGENT_GITCODE_PR_HEAD: '' })
    expect(gitcodeKind.environment!.values({ deployment, config: GitcodeConfigSchema.parse({}), trigger: feishuTrigger }))
      .toMatchObject({ DSH_SUPERAGENT_GITCODE_NUMBER: '', DSH_SUPERAGENT_GITCODE_PR_HEAD: '',
        DSH_SUPERAGENT_GITCODE_REPOSITORY: 'acme/widgets' })
  })
  it('declares the five variables with their descriptions', () => {
    expect(gitcodeKind.environment!.variables.map(variable => variable.key)).toEqual(['DSH_SUPERAGENT_GITCODE_REPOSITORY',
      'DSH_SUPERAGENT_GITCODE_ACCOUNT', 'DSH_SUPERAGENT_GITCODE_COMMIT_EMAIL', 'DSH_SUPERAGENT_GITCODE_NUMBER', 'DSH_SUPERAGENT_GITCODE_PR_HEAD'])
  })
})

describe('gitcode pull lifecycle polling', () => {
  it('observes a bound pull request\'s state each round, ending its ticket on merge', async () => {
    const h = host(quiet)
    h.store.threads.save({ key: 'gitcode:pull:9', ref: { source: SOURCE, id: 'pull:9' }, createdAt: new Date().toISOString(),
      subscriptions: ['t1'], correlated: [], pending: [], meta: { isPr: true, title: 'Fix', number: '9', url: 'u' } })
    h.store.tickets.save({ ...baseTicketOf('t1', 'one'), follows: [{ thread: 'gitcode:pull:9', own: true }] })
    gc(h, { 'pulls/9': { ...lifecyclePull(9), state: 'merged', merged_at: '2026-09-02T00:00:00Z', user: { login: 'agent-bot' },
      head: { sha: 'abc', ref: 'agent/one', repo: { full_name: 'infra-test/gctest1' } } },
      'pulls/9/comments': [] })
    await pollRound(h.ctx)
    expect(h.store.tickets.get('t1')).toMatchObject({ ended: { outcome: 'merged', at: '2026-09-02T00:00:00.000Z' } })
    h.store.close()
  })
  it('reads each pull at most once per round', async () => {
    const h = host(quiet)
    h.store.threads.save({ key: 'gitcode:pull:9', ref: { source: SOURCE, id: 'pull:9' }, createdAt: new Date().toISOString(),
      subscriptions: ['ticket'], correlated: [], pending: [], meta: { isPr: true, title: 'T', number: '9', url: 'u' } })
    h.store.threads.save({ key: 'gitcode:pull:10', ref: { source: SOURCE, id: 'pull:10' }, createdAt: new Date().toISOString(),
      subscriptions: ['ticket'], correlated: [], pending: [], meta: { isPr: true, title: 'T', number: '10', url: 'u' } })
    const reads: string[] = []
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    vi.spyOn(h.commands, 'run').mockImplementation(async (_p: string, args: string[]) => {
      reads.push(String(args[1]))
      const path = String(args[1]).replace(/^repos\/infra-test\/gctest1\//, '').split('?')[0]!
      if (path === 'pulls/9') return JSON.stringify(lifecyclePull(9))
      if (path === 'pulls/10') return JSON.stringify(lifecyclePull(10))
      if (path === 'pulls/9/comments' || path === 'pulls/10/comments') return '[]'
      throw new Error(`unmocked path: ${path}`)
    })
    await pollRound(h.ctx)
    expect(reads.filter(read => read.includes('pulls/9?') === false && /pulls\/9$/.test(read.split('?')[0]!))).toHaveLength(1)
    expect(reads.filter(read => /pulls\/10$/.test(read.split('?')[0]!))).toHaveLength(1)
    h.store.close()
  })
})

describe('gitcode branch CI', () => {
  const HEAD = '7584257be844d9416cf69330fd4ba5dc9de76960'
  const runItem = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({ workflow_run_id: 'r1', workflow_id: 'wf-ci',
    workflow_name: 'CI', status: 'FAILED', event: 'Push', head_branch: 'main', head_sha: HEAD, run_number: 3, ...fields })
  const jobItem = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({ id: 'j1', name: 'Check', status: 'FAILED', ...fields })
  const repoApi = (): Record<string, unknown> => ({ '': { full_name: 'infra-test/gctest1', default_branch: 'main' },
    'commits/main': { sha: HEAD } })
  /** Answers the CI reads: `api` paths plus the runs list and each run's jobs; records every command line. */
  function ci(h: ReturnType<typeof host>, api: Record<string, unknown>, runs: Record<string, unknown>[] = [],
    jobsByRun: Record<string, Record<string, unknown>[]> = {}): string[] {
    const lines: string[] = []
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program: string, args: string[]) => {
      lines.push(args.join(' '))
      if (args[0] === 'actions') return JSON.stringify(args[1] === 'job' ? (jobsByRun[args[3] ?? ''] ?? []) : runs)
      const path = String(args[1]).replace(/^repos\/infra-test\/gctest1\/?/, '').split('?')[0]!
      if (!(path in api)) throw new Error(`unmocked path: ${path}`)
      return JSON.stringify(api[path])
    })
    return lines
  }
  const state = (h: ReturnType<typeof host>) => h.store.get(KV.gitcode.branchCi)
  it('baselines the first observation, however red, and caches the failed run', async () => {
    const h = host({ ...quiet, observeCi: true })
    ci(h, repoApi(), [runItem()], { r1: [jobItem()] })
    await pollRound(h.ctx)
    expect(h.receive).not.toHaveBeenCalled()
    expect(state(h)).toEqual({ branch: 'main', failures: ['Check'], revision: 0,
      runs: { 'wf-ci': { id: 'r1', jobs: [{ name: 'Check', id: 'j1' }] } } })
  })
  it('triggers on each change of the failing set, with revision-numbered ids, the log pointer, and the thread fact', async () => {
    const h = host({ ...quiet, observeCi: true })
    ci(h, repoApi(), [runItem({ status: 'COMPLETED' })])
    await pollRound(h.ctx)
    ci(h, repoApi(), [runItem()], { r1: [jobItem()] })
    await pollRound(h.ctx)
    expect(h.receive).toHaveBeenCalledTimes(1)
    const trigger = h.receive.mock.calls[0]![0]!
    expect(trigger.id).toBe(key('gitcode-ci', 'branch:main', '1'))
    expect(trigger.threads).toEqual([{ source: SOURCE, id: 'ci:main' }])
    expect(trigger.meta).toMatchObject({ ci: true, branch: 'main', sha: HEAD, revision: 1, runNumber: '3', runId: 'r1' })
    expect(trigger.text).toContain('Check')
    expect(trigger.text).toContain('gc actions job log r1 j1 -R infra-test/gctest1')
    expect(trigger.url).toBe(`https://gitcode.com/infra-test/gctest1/commits/detail/${HEAD}`)
    expect(h.store.threads.get('gitcode:ci:main')?.meta).toMatchObject({ facts: { ci: { value: '1 failing' } } })
    ci(h, repoApi(), [runItem({ workflow_run_id: 'r2', run_number: 4 })], { r2: [jobItem({ id: 'j2', name: 'Lint' })] })
    await pollRound(h.ctx)
    ci(h, repoApi(), [runItem({ workflow_run_id: 'r3', run_number: 5, status: 'COMPLETED' })])
    await pollRound(h.ctx)
    expect(h.receive.mock.calls.map(([trigger]) => trigger.id)).toEqual([
      key('gitcode-ci', 'branch:main', '1'), key('gitcode-ci', 'branch:main', '2'), key('gitcode-ci', 'branch:main', '3')])
    expect(h.receive.mock.calls.at(-1)![0]!.text).toContain('recovered')
    expect(h.receive.mock.calls.at(-1)![0]!.text).toContain('Lint')
  })
  it('retains the previous failures while runs are in flight, and reads no jobs for an unchanged failed run', async () => {
    const h = host({ ...quiet, observeCi: true })
    ci(h, repoApi(), [runItem()], { r1: [jobItem()] })
    await pollRound(h.ctx)
    ci(h, repoApi(), [runItem({ workflow_run_id: 'r2', run_number: 4, status: 'RUNNING' })])
    await pollRound(h.ctx)
    expect(h.receive).not.toHaveBeenCalled()
    expect(state(h)!.failures).toEqual(['Check'])
    ci(h, repoApi(), [runItem({ workflow_run_id: 'r2', run_number: 4 })], { r2: [jobItem()] })
    await pollRound(h.ctx)
    expect(h.receive).not.toHaveBeenCalled()
    const lines = ci(h, repoApi(), [runItem({ workflow_run_id: 'r2', run_number: 4 })], { r2: [jobItem()] })
    await pollRound(h.ctx)
    expect(lines.filter(line => line.startsWith('actions job'))).toEqual([])
    expect(state(h)!.runs).toEqual({ 'wf-ci': { id: 'r2', jobs: [{ name: 'Check', id: 'j1' }] } })
  })
  it('starts afresh when the default branch is renamed, without a trigger', async () => {
    const h = host({ ...quiet, observeCi: true })
    ci(h, repoApi(), [runItem()], { r1: [jobItem()] })
    await pollRound(h.ctx)
    ci(h, { '': { full_name: 'infra-test/gctest1', default_branch: 'dev' }, 'commits/dev': { sha: 'fff0000000000000000000000000000000000000' } },
      [runItem({ workflow_run_id: 'r9', run_number: 9, head_branch: 'dev', head_sha: 'fff0000000000000000000000000000000000000' })], { r9: [jobItem()] })
    await pollRound(h.ctx)
    expect(h.receive).not.toHaveBeenCalled()
    expect(state(h)).toEqual({ branch: 'dev', failures: ['Check'], revision: 0,
      runs: { 'wf-ci': { id: 'r9', jobs: [{ name: 'Check', id: 'j1' }] } } })
  })
  it('clears the baseline when the switch goes off, keeps the revision, and continues after re-enabling', async () => {
    const h = host({ ...quiet, observeCi: true })
    ci(h, repoApi(), [runItem({ status: 'COMPLETED' })])
    await pollRound(h.ctx)
    ci(h, repoApi(), [runItem()], { r1: [jobItem()] })
    await pollRound(h.ctx)
    expect(state(h)!.revision).toBe(1)
    const off = { sources: { gitcode: { enabled: true, config: { ...quiet, observeCi: false } } },
      policy: { sources: { gitcode: { allowed: [{ id: 'alice' }] } } } }
    h.store.saveSettings(SettingsSchema.parse(off))
    ci(h, repoApi(), [])
    await pollRound(h.ctx)
    expect(state(h)).toEqual({ revision: 1 })
    h.store.saveSettings(SettingsSchema.parse({ ...off, sources: { gitcode: { enabled: true, config: { ...quiet, observeCi: true } } } }))
    ci(h, repoApi(), [runItem({ workflow_run_id: 'r4', run_number: 6, status: 'COMPLETED' })])
    await pollRound(h.ctx)
    ci(h, repoApi(), [runItem({ workflow_run_id: 'r5', run_number: 7 })], { r5: [jobItem()] })
    await pollRound(h.ctx)
    expect(h.receive).toHaveBeenCalledTimes(2)
    expect(h.receive.mock.calls.at(-1)![0]!.id).toBe(key('gitcode-ci', 'branch:main', '2'))
  })
  it('aggregates each workflow\'s newest run at the branch HEAD, not just the newest run', async () => {
    const h = host({ ...quiet, observeCi: true })
    ci(h, repoApi(), [runItem({ workflow_run_id: 'r0', status: 'COMPLETED' }),
      runItem({ workflow_id: 'wf-lint', workflow_name: 'Lint', workflow_run_id: 'r00', run_number: 2, status: 'COMPLETED' })])
    await pollRound(h.ctx)
    ci(h, repoApi(), [runItem({ workflow_run_id: 'r1' }),
      runItem({ workflow_id: 'wf-lint', workflow_name: 'Lint', workflow_run_id: 'r2', run_number: 4 })],
      { r1: [jobItem()], r2: [jobItem({ id: 'j2', name: 'Lint' })] })
    await pollRound(h.ctx)
    expect(h.receive).toHaveBeenCalledTimes(1)
    expect(state(h)!.failures).toEqual(['Check', 'Lint'])
    expect(h.receive.mock.calls[0]![0]!.text).toContain('Lint')
  })
  it('fails the round when the repository reports no default branch, while the streams still run', async () => {
    const h = host({ observeIssues: true, observeCi: true })
    ci(h, { '': { full_name: 'infra-test/gctest1' }, issues: [], 'issues/comments': [] })
    await expect(pollRound(h.ctx)).rejects.toThrow('default branch CI')
    expect(sinceOf(h)).toBeDefined()
  })
})
