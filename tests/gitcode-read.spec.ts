/** GitCode thread context: conversation pages and review-discussion reads for assessments. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Commands } from '../src/infra/commands.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { commentTrigger } from '../src/sources/gitcode-trigger.ts'
import { conversationPage, gitcodeThreadContext, readGitcode } from '../src/sources/gitcode-read.ts'
import { GitcodeConfigSchema } from '../src/sources/gitcode.ts'

const config = GitcodeConfigSchema.parse({})
const commands = new Commands(() => testDeployment({ gitcode: { cli: '/bin/gc-agent', login: 'agent-bot', repository: 'infra-test/gctest1', email: 'agent-bot@example.invalid' } }),
  {}, new AbortController().signal)
afterEach(() => vi.restoreAllMocks())
/** Mocks the gc CLI by path; an unmapped path fails the test loudly. */
const route = (map: Record<string, unknown>) => vi.spyOn(commands, 'run').mockImplementation(async (_program: string, args: string[]) => {
  const path = String(args[1]).replace(/^repos\/infra-test\/gctest1\//, '').split('?')[0]!.replace(/\/$/, '')
  const value = map[path]
  if (value === undefined) throw new Error(`unmocked path: ${path}`)
  return JSON.stringify(value)
})
const comment = (id: number, fields: Record<string, unknown> = {}): Record<string, unknown> => ({ id, body: `comment ${id}`,
  user: { login: 'carol' }, created_at: `2026-09-09T00:00:0${id}Z`, updated_at: `2026-09-09T00:00:0${id}Z`, ...fields })
const issueDetail = { id: 1, number: '30', title: 'Fix the leak', state: 'open', body: 'Details', user: { login: 'carol' },
  created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z', html_url: 'https://gitcode.com/infra-test/gctest1/issues/30' }

it('reads a conversation page with the description first on page 1 and the next page while the page is full', async () => {
  route({ 'issues/30': issueDetail, 'issues/30/comments': Array.from({ length: 100 }, (_, index) => comment(100 - index)) })
  const page = await conversationPage(commands, 'issue', '30', 1)
  expect(page.messages[0]).toMatchObject({ id: 'https://gitcode.com/infra-test/gctest1/issues/30', from: 'carol', text: 'Fix the leak\n\nDetails' })
  expect(page.messages[1]).toMatchObject({ id: '1', from: 'carol', text: 'comment 1' })
  expect(page.messages.length).toBe(101)
  expect(page.next).toBe('2')
})

it('reads a later page without the description, and ends the pages at a short page', async () => {
  const run = route({ 'issues/30/comments': [comment(3), comment(2), comment(1)] })
  const page = await conversationPage(commands, 'issue', '30', 2)
  expect(page.messages.map(message => message.id)).toEqual(['1', '2', '3'])
  expect(page.next).toBeNull()
  expect(run).toHaveBeenCalledWith('/bin/gc-agent', ['api', expect.stringContaining('page=2'), '--no-interactive', '--no-update-check'])
})

it('threads a discussion through its first comment and marks inline comments with their file and line', async () => {
  route({ 'pulls/11/comments': [comment(3), comment(2, { discussion_id: 'd1' }), comment(1, { discussion_id: 'd1', diff_file: 'src/render.ts', diff_position: 43 })] })
  const page = await conversationPage(commands, 'pull', '11', 2)
  expect(page.messages).toMatchObject([
    { id: '1', path: 'src/render.ts', line: 43 },
    { id: '2', reply_to: '1' },
    { id: '3' }])
})

it('reads a pull discussion as the thread of an inline trigger, its root alone when asked', async () => {
  route({ 'pulls/11/comments': [comment(3, { discussion_id: 'd2' }), comment(2, { discussion_id: 'd1' }), comment(1, { discussion_id: 'd1', diff_file: 'a.ts', diff_position: 1 })] })
  const trigger = commentTrigger({ id: 2, body: 'comment 2', user: { login: 'carol' }, created_at: 'x', updated_at: 'x', discussion_id: 'd1' },
    { kind: 'pull', number: '11', discussionId: 'd1' }, 'agent-bot')
  const thread = await gitcodeThreadContext.read(commands, trigger, 'thread', undefined, config)
  expect(thread.messages.map(message => message.id)).toEqual(['1', '2'])
  expect(thread.status).toBe('review_thread')
  const root = await gitcodeThreadContext.read(commands, trigger, 'root', undefined, config)
  expect(root.messages.map(message => message.id)).toEqual(['1'])
})

it('reads a conversation through the thread context by cursor page', async () => {
  route({ 'issues/30': issueDetail, 'issues/30/comments': [comment(2), comment(1)] })
  const trigger = commentTrigger({ id: 2, body: 'comment 2', user: { login: 'carol' }, created_at: 'x', updated_at: 'x' }, { kind: 'issue', number: '30' }, 'agent-bot')
  const part = await gitcodeThreadContext.read(commands, trigger, 'thread', '1', config)
  expect(part.messages.map(message => message.id)).toEqual(['https://gitcode.com/infra-test/gctest1/issues/30', '1', '2'])
  expect(gitcodeThreadContext.messageId(trigger)).toBe('2')
})

describe('gitcode resources', () => {
  const pullDetail = { id: 2, number: '11', title: 'Fix', state: 'open', body: '', user: { login: 'bob' }, html_url: 'x' }
  it('reads issues, pulls and their comments and threads through readGitcode, and refuses reviews and checks', async () => {
    route({ 'issues/30': issueDetail, 'issues/30/comments': [comment(2), comment(1)],
      'pulls/11': pullDetail, 'pulls/11/comments': [comment(3), comment(2, { discussion_id: 'd1' }), comment(1, { discussion_id: 'd1' })] })
    expect(await readGitcode(commands, 'gitcode/issues/30')).toMatchObject({ number: '30', title: 'Fix the leak', state: 'open',
      id: 'https://gitcode.com/infra-test/gctest1/issues/30', text: 'Fix the leak\n\nDetails' })
    expect(await readGitcode(commands, 'gitcode/pulls/11/comments/1')).toMatchObject({ messages: [expect.objectContaining({ id: '1' }), expect.objectContaining({ id: '2' }), expect.objectContaining({ id: '3' })] })
    expect(await readGitcode(commands, 'gitcode/pulls/11/thread/2')).toMatchObject({ messages: [expect.objectContaining({ id: '1' }), expect.objectContaining({ id: '2' })] })
    await expect(readGitcode(commands, 'gitcode/pulls/11/reviews')).rejects.toThrow('GitCode has no review list')
    await expect(readGitcode(commands, 'gitcode/pulls/11/checks')).rejects.toThrow('CI')
    await expect(readGitcode(commands, 'gitcode/unknown')).rejects.toThrow()
  })
})
