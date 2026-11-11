/** Validates the GitCode v5 payload schemas against captured real responses (docs/gitcode-api-mapping.md). */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { GitcodeCommentSchema, GitcodeIssueSchema, GitcodePullSchema, GitcodeRepoSchema, GitcodeUserSchema, SOURCE, threadId } from '../src/sources/gitcode-trigger.ts'

const fixture = (name: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/gitcode/${name}`, import.meta.url)), 'utf8'))
const items = (name: string): unknown[] => {
  const value = fixture(name)
  if (!Array.isArray(value)) throw new Error(`${name} is not a list fixture`)
  return value
}

describe('gitcode schemas against captured fixtures', () => {
  it('parses every captured issue list item', () => {
    for (const item of items('issues-desc.json')) expect(() => GitcodeIssueSchema.parse(item)).not.toThrow()
    for (const item of items('issues-asc-since.json')) expect(() => GitcodeIssueSchema.parse(item)).not.toThrow()
  })
  it('parses the captured issue detail', () => {
    expect(() => GitcodeIssueSchema.parse(fixture('issue-detail.json'))).not.toThrow()
  })
  it('parses every captured comment, and the repo-wide stream carries its issue routing in target', () => {
    for (const item of items('issues-comments.json')) expect(() => GitcodeCommentSchema.parse(item)).not.toThrow()
    for (const item of items('issue-comments.json')) expect(() => GitcodeCommentSchema.parse(item)).not.toThrow()
    for (const item of items('pull-comments.json')) expect(() => GitcodeCommentSchema.parse(item)).not.toThrow()
    const routed = GitcodeCommentSchema.parse(items('issues-comments.json')[0])
    expect(String(routed.target?.issue?.number)).toBe('1')
  })
  it('parses every captured pull list item and the pull detail', () => {
    for (const item of items('pulls-desc.json')) expect(() => GitcodePullSchema.parse(item)).not.toThrow()
    expect(() => GitcodePullSchema.parse(fixture('pull-detail.json'))).not.toThrow()
  })
  it('parses the captured user and repository objects', () => {
    expect(() => GitcodeUserSchema.parse(fixture('user.json'))).not.toThrow()
    expect(GitcodeRepoSchema.parse(fixture('repo-detail.json')).full_name).toBe('infra-test/gctest1')
  })
  it('rejects payloads missing required identity fields', () => {
    expect(() => GitcodeUserSchema.parse({ id: 1 })).toThrow()
    expect(() => GitcodeIssueSchema.parse({ id: 1, title: 'x' })).toThrow()
  })
  it('names threads with a type prefix over the per-repository number', () => {
    expect(SOURCE).toBe('gitcode')
    expect(threadId('issue', '63')).toBe('issue:63')
    expect(threadId('pull', 11)).toBe('pull:11')
  })
})

describe('gitcode fixture hygiene', () => {
  it('captures no personal email addresses', () => {
    const { readdirSync } = require('node:fs') as typeof import('node:fs')
    const dir = fileURLToPath(new URL('./fixtures/gitcode', import.meta.url))
    // `git@host:...` ssh URLs are machine accounts, not personal data; everything else mail-shaped is.
    const personal = (value: string): boolean =>
      /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) && !value.startsWith('git@')
    const walk = (value: unknown, offenders: string[]): void => {
      if (typeof value === 'string') { if (personal(value)) offenders.push(value) }
      else if (Array.isArray(value)) for (const item of value) walk(item, offenders)
      else if (value && typeof value === 'object') for (const item of Object.values(value)) walk(item, offenders)
    }
    const offenders: string[] = []
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      walk(JSON.parse(readFileSync(join(dir, name), 'utf8')), offenders)
    }
    expect(offenders).toEqual([])
  })
})
