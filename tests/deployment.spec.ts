import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, executable, machineOf, resolveFeishuBot, resolveGitcodeDeployment, resolveGithubAccount, type Machine, type Probe } from '../src/deployment.ts'
import { gitEnv } from './fixtures/git.ts'

const exec = promisify(execFile)
let dir: string
let path: string
const program = (file: string, body = ''): string => { writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file }
/** Fake gh CLI signed in as `login` with configurable push access to acme/widgets (including its former name acme/gadgets). */
const gh = (file: string, login: string, push = true): string => program(file, `case "$*" in\n  "api user") echo '{"login":"${login}","id":7}' ;;\n  "api repos/acme/"*" --jq {name: .full_name, push: .permissions.push}") echo '{"name":"acme/widgets","push":${push}}' ;;\n  *) exit 1 ;;\nesac`)
/** Fake gc CLI signed in as `login`, with `level` collaborator access (50 = Owner, 30 = Developer) to acme/widgets (including its former name acme/gadgets). */
const gc = (file: string, login: string, level = 50, listed = true, fillers = 0): string => {
  // The collaborator roster the stub serves: v5 paginates 10 per page by default, so the bare call sees only the
  // first 10 members — the paginated caller (per_page=100, short page ends) sees them all.
  const members = [{ login: 'someone-else', access_level: 50 },
    ...Array.from({ length: fillers }, (_, index) => ({ login: `filler-${index}`, access_level: 30 })),
    ...(listed ? [{ login, access_level: level }] : [])]
  const arms = (repo: string): string[] => {
    const pages = Array.from({ length: Math.ceil(members.length / 100) }, (_, index) => JSON.stringify(members.slice(index * 100, (index + 1) * 100)))
    return [...pages.map((body, index) => `  "api ${repo}/collaborators?per_page=100&page=${index + 1}") echo '${body}' ;;`),
      `  "api ${repo}/collaborators") echo '${JSON.stringify(members.slice(0, 10))}' ;;`]
  }
  return program(file, `case "$*" in
  "api user") echo '{"login":"${login}","email":"agent-bot@example.invalid"}' ;;
  "api repos/acme/widgets"|"api repos/acme/gadgets") echo '{"full_name":"acme/widgets"}' ;;
${[...arms('repos/acme/widgets'), ...arms('repos/acme/gadgets')].join('\n')}
  *) exit 1 ;;
esac`)
}
/** Fake lark-cli script body returning canned auth, strict-mode, and bot info responses. */
const lark = (status: object, mode = 'bot', bot: object = { bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0 }): string =>
  `case "$*" in\n  "auth status") echo '${JSON.stringify(status)}' ;;\n  "config strict-mode") echo 'strict-mode: ${mode} (source: profile)' ;;\n  "api GET /open-apis/bot/v3/info --as bot --format ndjson") echo '${JSON.stringify(bot)}' ;;\nesac`
const minimal = (overrides: Record<string, unknown> = {}) => ({ stateDir: join(dir, 'state'), ...overrides })
const machine = (overrides: Partial<Machine> = {}): Machine => ({ ...machineOf(Config(minimal())), ...overrides })
/** Runs commands like worker shells do, but locally: the stand-ins first on PATH, then the system's git. */
const probe: Probe = async argv => (await exec(argv[0]!, argv.slice(1), { env: { PATH: path, HOME: dir } })).stdout
const setupError = (place: string, code: string, values: Record<string, unknown> = {}) => expect.objectContaining({ place, code, values: expect.objectContaining(values) })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'deployment-'))
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true }); mkdirSync(join(dir, 'widgets', 'src'), { recursive: true })
  path = [join(dir, 'state-link', 'worker-bin'), `${join(dir, 'state', 'worker-bin')}/`, join(dir, 'bin'), '/usr/bin', '/bin'].join(':')
  gh(join(dir, 'bin', 'gh'), 'Agent-Bot')
  gc(join(dir, 'bin', 'gc'), 'Agent-Bot')
  program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', brand: 'lark', identities: { bot: { status: 'ready' } } }))
  // Stale worker shims with the same binary name must be skipped regardless of PATH normalization or symlinks.
  program(join(dir, 'state', 'worker-bin', 'gh'))
  symlinkSync(join(dir, 'state'), join(dir, 'state-link'))
  await exec('git', ['init', '-q', join(dir, 'widgets')], { env: gitEnv() })
  await exec('git', ['-C', join(dir, 'widgets'), 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { env: gitEnv() })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

// Setup spawns CLI subprocesses that can take several seconds when tests run in parallel.
vi.setConfig({ testTimeout: 30_000 })

describe('configuration schema', () => {
  it('requires only the state directory and reads the editable fields through references', () => {
    expect(() => Config({})).toThrow('stateDir')
    const read = machineOf(Config({ stateDir: join(dir, 'state') }))
    // Limits are volatile references that the loader updates in place and callers read when used.
    expect({ ...read, promptMaxChars: read.promptMaxChars.get(), admissionContextMaxPages: read.admissionContextMaxPages.get(),
      admissionContextTimeoutMs: read.admissionContextTimeoutMs.get() })
      .toEqual({ stateDir: join(dir, 'state'), promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 })
    expect(() => Config(minimal({ stateDir: 'relative/dir' }))).toThrow()
    expect(() => Config(minimal({ stateDir: '~/dir' }))).toThrow()
  })
  it('names keys the configuration does not define, and where the values of older keys live now', () => {
    const raw = minimal({ repository: 'acme/widgets', repositoryPath: '/srv/widgets', blockedCommands: [], author: { name: 'Alice' }, extra: 1 })
    expect(() => machineOf(Config(raw))).toThrow('keys it does not use: repository (now on the GitHub Source), repositoryPath (now in the prepare command of the Execution settings), blockedCommands (now in the Execution settings), author (now prompt text), extra;')
  })
})

describe('setup', () => {
  it('reads the repository from the GitCode Source and the accounts from their CLIs, skipping the worker shims', async () => {
    const deployment = await resolveGitcodeDeployment(machine(), { repository: 'acme/widgets', cli: 'gc' }, probe, path)
    expect(deployment).toMatchObject({ repository: 'acme/widgets',
      gitcode: { cli: join(dir, 'bin', 'gc'), login: 'Agent-Bot', repository: 'acme/widgets', email: 'agent-bot@example.invalid' } })
    expect(deployment).not.toHaveProperty('feishu')
    expect(deployment).not.toHaveProperty('github')
    // A renamed repository is still resolved by its old name; event payloads carry GitCode's current full_name.
    expect((await resolveGitcodeDeployment(machine(), { repository: 'acme/gadgets', cli: 'gc' }, probe, path)).repository).toBe('acme/widgets')
  })
  it('refuses to deploy without push access, and names what setup needs and where it is set', async () => {
    const needs = (place: string, code: string, values: Record<string, unknown>, gitcode: unknown) =>
      expect(resolveGitcodeDeployment(machine(), gitcode, probe, path)).rejects.toEqual(setupError(place, code, values))
    const repository = 'acme/widgets'
    await needs('gitcode', 'gitcodeRepositoryUnset', {}, { cli: 'gc' })
    await needs('gitcode', 'gitcodeCliUnset', {}, { repository })
    await needs('gitcode', 'gitcodeCliMissing', { output: `${join(dir, 'missing')} is not an executable file` }, { repository, cli: join(dir, 'missing') })
    await needs('gitcode', 'gitcodeCliMissing', { output: 'bin/gc must be a command name or an absolute path' }, { repository, cli: 'bin/gc' })
    await needs('gitcode', 'gitcodeCliFailed', {}, { repository, cli: program(join(dir, 'bin', 'gc-broken'), 'exit 1') })
    await needs('gitcode', 'gitcodeNoAccount', {}, { repository, cli: program(join(dir, 'bin', 'gc-anonymous'), `echo '{}'`) })
    // Reported login but no usable email: a distinct problem, not "no account" — the fix is the account's profile.
    const emailless = program(join(dir, 'bin', 'gc-emailless'), `case "$*" in
  "api user") echo '{"login":"Agent-Bot"}' ;;
  *) exit 1 ;;
esac`)
    await needs('gitcode', 'gitcodeNoEmail', { account: 'Agent-Bot' }, { repository, cli: emailless })
    await needs('gitcode', 'gitcodeNoEmail', { account: 'Agent-Bot' }, { repository, cli: program(join(dir, 'bin', 'gc-empty-email'), `echo '{"login":"Agent-Bot","email":""}'`) })
    // Signed in, but the account is missing from the collaborators list or below Developer (30): it cannot push.
    await needs('gitcode', 'gitcodeRepositoryReadOnly', { account: 'Agent-Bot', repository }, { repository, cli: gc(join(dir, 'bin', 'gc-outsider'), 'Agent-Bot', 50, false) })
    await needs('gitcode', 'gitcodeRepositoryReadOnly', { account: 'Agent-Bot', repository }, { repository, cli: gc(join(dir, 'bin', 'gc-reader'), 'Agent-Bot', 20) })
    // Developer (30) is exactly the boundary: it pushes.
    const developer = await resolveGitcodeDeployment(machine(), { repository, cli: gc(join(dir, 'bin', 'gc-developer'), 'Agent-Bot', 30) }, probe, path)
    expect(developer.gitcode.login).toBe('Agent-Bot')
    // A collaborator beyond the first page (v5 serves 10 per page by default) still resolves: the table is read
    // to its short page (#35) — a 107-member roster puts Agent-Bot on page 2.
    const paged = await resolveGitcodeDeployment(machine(), { repository, cli: gc(join(dir, 'bin', 'gc-many'), 'Agent-Bot', 30, true, 105) }, probe, path)
    expect(paged.gitcode.login).toBe('Agent-Bot')
    // The repository object is unreadable, or the CLI answers garbage.
    const unreadable = program(join(dir, 'bin', 'gc-404'), `case "$*" in
  "api user") echo '{"login":"Agent-Bot","email":"agent-bot@example.invalid"}' ;;
  *) echo 'HTTP 404' >&2; exit 1 ;;
esac`)
    await needs('gitcode', 'gitcodeRepositoryUnreadable', { account: 'Agent-Bot', repository, output: expect.stringContaining('HTTP 404') }, { repository, cli: unreadable })
    const garbage = program(join(dir, 'bin', 'gc-garbage'), `case "$*" in
  "api user") echo '{"login":"Agent-Bot","email":"agent-bot@example.invalid"}' ;;
  *) echo 'not json' ;;
esac`)
    await needs('gitcode', 'gitcodeRepositoryUnreported', { repository }, { repository, cli: garbage })
    expect(() => executable('nothing-here', join(dir, 'bin'))).toThrow('nothing-here is not an executable file on PATH')
  })
  it('resolves the optional GitHub account beside the backbone, or leaves it unset', async () => {
    expect(await resolveGithubAccount(machine(), {}, probe, path)).toBeUndefined()
    expect(await resolveGithubAccount(machine(), { cli: 'gh' }, probe, path)).toEqual({ cli: join(dir, 'bin', 'gh'), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' })
    await expect(resolveGithubAccount(machine(), { cli: program(join(dir, 'bin', 'gh-broken'), 'exit 1') }, probe, path))
      .rejects.toEqual(setupError('github', 'githubCliFailed', {}))
    await expect(resolveGithubAccount(machine(), { cli: program(join(dir, 'bin', 'gh-anonymous'), `echo '{}'`) }, probe, path))
      .rejects.toEqual(setupError('github', 'githubNoAccount', {}))
  })
  it('reads the Feishu bot from a bot-only lark-cli, or finds none when the Feishu Source names no CLI', async () => {
    expect(await resolveFeishuBot(machine(), {}, probe, path)).toBeUndefined()
    expect(await resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).toEqual({ cli: join(dir, 'bin', 'lark-cli'), appId: 'cli_bot', brand: 'lark', botId: 'ou_bot', name: 'Widgets Bot' })
    const refuses = async (code: string, values: Record<string, unknown> = {}) => expect(resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).rejects.toEqual(setupError('feishu', code, values))
    program(join(dir, 'bin', 'lark-cli'), lark({ identities: { bot: { status: 'ready' } } }))
    await refuses('feishuNoApp')
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'missing' } } }))
    await refuses('feishuBotNotReady', { app: 'cli_bot', status: 'missing' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'off'))
    await refuses('feishuUserIdentity', { mode: 'off' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'bot', { code: 0, data: {} }))
    await refuses('feishuNoBot')
    program(join(dir, 'bin', 'lark-cli'), 'echo "not configured" >&2; exit 1')
    await refuses('feishuCliFailed', { output: expect.stringContaining('not configured') })
  })
})
