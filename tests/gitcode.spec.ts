/** GitCode Source: Trigger translation, polling, channel, and kind. */
import { describe, expect, it } from 'vitest'
import { key, type Trigger } from '../src/core/index.ts'
import { SETUP_FIELDS, resolveGitcodeAccount } from '../src/deployment.ts'
import { testDeployment, testMachine } from './fixtures/deployment.ts'
import { SOURCE, commentTrigger, gitcodeAddress, gitcodeChannel, gitcodePage, issueTrigger, mentions, pullTrigger, threadId,
  type GitcodeComment, type GitcodeIssue, type GitcodePull } from '../src/sources/gitcode-trigger.ts'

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

describe('gitcode account resolution', () => {
  const machine = testMachine()
  const probeOf = (login: string, fullName: string) => async (argv: string[]) =>
    argv[2] === 'user' ? JSON.stringify({ login }) : JSON.stringify({ full_name: fullName })
  it('stays undefined while the source is unconfigured', async () => {
    expect(await resolveGitcodeAccount(machine, {}, probeOf('x', 'y'))).toBeUndefined()
    expect(await resolveGitcodeAccount(machine, { repository: 'a/b' }, probeOf('x', 'y'))).toBeUndefined()
    expect(await resolveGitcodeAccount(machine, { cli: '/bin/sh' }, probeOf('x', 'y'))).toBeUndefined()
  })
  it('resolves the login and the canonical repository name', async () => {
    expect(await resolveGitcodeAccount(machine, { repository: 'Infra-Test/gctest1', cli: '/bin/sh' }, probeOf('agent-bot', 'infra-test/gctest1')))
      .toEqual({ cli: '/bin/sh', login: 'agent-bot', repository: 'infra-test/gctest1' })
  })
  it('throws a setup error placed on the gitcode source when its CLI or account fails', async () => {
    const failing = async (): Promise<string> => { throw new Error('nope') }
    await expect(resolveGitcodeAccount(machine, { repository: 'a/b', cli: '/bin/sh' }, failing)).rejects.toMatchObject({ place: 'gitcode' })
    await expect(resolveGitcodeAccount(machine, { repository: 'a/b', cli: '/bin/sh' }, probeOf('', 'a/b'))).rejects.toMatchObject({ place: 'gitcode' })
    await expect(resolveGitcodeAccount(machine, { repository: 'a/b', cli: '/bin/sh' }, probeOf('agent-bot', ''))).rejects.toMatchObject({ place: 'gitcode' })
  })
  it('registers its setup fields and the optional deployment account', () => {
    expect(SETUP_FIELDS.gitcode).toEqual(['repository', 'cli'])
    expect(testDeployment({ gitcode: { cli: '/bin/sh', login: 'agent-bot', repository: 'a/b' } }).gitcode?.login).toBe('agent-bot')
    expect(testDeployment().gitcode).toBeUndefined()
  })
})
