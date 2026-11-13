import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SENSITIVE_ENV_PATTERN, type SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { GIT_LOCATION, agentVariables, credentialHelper, runAsWorker, verifyDirectory, verifyEnvironment, withoutDirectory, workerBin, workerGitConfig, writeEnvironment }
  from '../src/infra/environment.ts'
import { CliError } from '../src/infra/commands.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'

// Git and shell subprocesses can exceed the 5s default timeout when the test suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
let dir: string
const program = (path: string, body: string): string => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path }
/** Worker shell environment after DSH strips credential-shaped variables. */
const workerEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !SENSITIVE_ENV_PATTERN.test(entry[0])))
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'environment-')); mkdirSync(join(dir, 'real')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('worker shims', () => {
  it('run a wrapper that calls `gh` by name without reaching the shim again, and keep the caller\'s other PATH entries', async () => {
    program(join(dir, 'real', 'gh'), 'echo "{\\"login\\":\\"agent-bot\\",\\"config\\":\\"$GH_CONFIG_DIR\\",\\"path\\":\\"$PATH\\"}"')
    const wrapper = program(join(dir, 'gh-agent'), `GH_CONFIG_DIR=${dir}/agent-config exec gh "$@"`)
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github!, cli: wrapper }, feishu: undefined }), [])
    const bin = workerBin(dir)
    const path = [bin, join(dir, 'venv'), join(dir, 'real'), '/usr/bin', '/bin'].join(':')
    const { stdout } = await exec('gh', ['api', 'user'], { env: { PATH: path }, timeout: 10_000 })
    expect(JSON.parse(stdout)).toEqual({ login: 'agent-bot', config: `${dir}/agent-config`, path: [join(dir, 'venv'), join(dir, 'real'), '/usr/bin', '/bin'].join(':') })
  })
  it('make `lark-cli` fail without a Feishu bot and each blocked command fail with the agent\'s login', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), ['personal-gh'])
    const bin = workerBin(dir)
    await expect(exec(join(bin, 'lark-cli'), ['im', '+chat-list'])).rejects.toMatchObject({ code: 1, stderr: 'lark-cli is unavailable: this installation has no Feishu bot.\n' })
    await expect(exec(join(bin, 'personal-gh'), [])).rejects.toMatchObject({ code: 1, stderr: 'personal-gh is blocked in this installation; use gc, which acts as agent-bot.\n' })
  })
  it('keep `gh` and `lark-cli` working, and `git` usable through its shim, when the blocked commands name the commands workers need', async () => {
    const gh = program(join(dir, 'gh-agent'), 'echo gh "$@"'), lark = program(join(dir, 'lark-bot'), 'echo lark "$@"')
    const base = testDeployment()
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...base.github!, cli: gh }, feishu: { ...base.feishu!, cli: lark } }), ['gh', 'git', 'lark-cli'])
    const bin = workerBin(dir)
    expect([(await exec(join(bin, 'gh'), ['api', 'user'])).stdout, (await exec(join(bin, 'lark-cli'), ['im'])).stdout]).toEqual(['gh api user\n', 'lark im\n'])
    expect(readdirSync(bin)).toContain('git')
    expect((await exec(join(bin, 'git'), ['--version'])).stdout).toContain('git version')
  })
  /** A clone of a bare remote whose one commit carries the CALLHOME marker, a gitleaks double that fails on it, and the written environment. */
  const secretRepo = async (): Promise<{ remote: string; repo: string; env: Record<string, string | undefined> }> => {
    const remote = join(dir, 'remote.git'), repo = join(dir, 'repo')
    await exec('git', ['init', '-q', '--bare', remote], { env: gitEnv() })
    await exec('git', ['init', '-q', repo], { env: gitEnv() })
    await exec('git', ['-C', repo, 'config', 'user.email', 't@example.invalid'], { env: gitEnv() })
    await exec('git', ['-C', repo, 'config', 'user.name', 't'], { env: gitEnv() })
    writeFileSync(join(repo, 'note.txt'), 'CALLHOME\n')
    await exec('git', ['-C', repo, 'add', '.'], { env: gitEnv() })
    await exec('git', ['-C', repo, 'commit', '-q', '-m', 'add the note'], { env: gitEnv() })
    program(join(dir, 'gitleaks'), [
      `printf '%s\\n' "$*" > '${join(dir, 'scan-argv')}'`,
      `printf '%s\\n' "$PATH" > '${join(dir, 'scan-path')}'`,
      `for a in "$@"; do case "$a" in --log-opts=*) opts=\${a#--log-opts=};; esac; done`,
      'git log $opts -p 2>/dev/null | grep -q CALLHOME && { echo "leak: CALLHOME" >&2; exit 1; }',
      'exit 0',
    ].join('\n'))
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    const env = gitEnv({ GIT_CONFIG_GLOBAL: workerGitConfig(dir), GIT_CONFIG_NOSYSTEM: '1',
      PATH: [dir, workerBin(dir), process.env.PATH ?? ''].join(':') })
    return { remote, repo, env }
  }
  it('scans every push through the git shim: a secret blocks it with the guidance, the remediated push passes', async () => {
    const { remote, repo, env } = await secretRepo()
    const bin = workerBin(dir)
    const failure = await exec(join(bin, 'git'), ['push', remote, 'HEAD:refs/heads/main'], { cwd: repo, env }).catch(error => error as { code?: number; stderr?: string })
    expect(failure).toMatchObject({ code: 1 })
    expect(failure.stderr).toContain('gitleaks stopped this push: remove the secret(s) it names from these commits and push again.')
    expect(failure.stderr).toContain('A false positive belongs in the repository\'s .gitleaks.toml; never bypass the scan.')
    expect((await exec('git', ['ls-remote', remote], { env: gitEnv() })).stdout.trim()).toBe('')
    // The scanner saw the local-branches range and ran with the shim directory stripped from its PATH (no recursion).
    expect(readFileSync(join(dir, 'scan-argv'), 'utf8')).toContain('--log-opts=HEAD --branches --not --remotes')
    expect(readFileSync(join(dir, 'scan-path'), 'utf8')).not.toContain(workerBin(dir))
    // Remediate (rewrite the secret out of the commit) and the push passes; a re-push with nothing new is clean.
    writeFileSync(join(repo, 'note.txt'), 'clean\n')
    await exec('git', ['-C', repo, 'add', '.'], { env: gitEnv() })
    await exec('git', ['-C', repo, 'commit', '-q', '--amend', '-m', 'clean note'], { env: gitEnv() })
    await exec(join(bin, 'git'), ['push', remote, 'HEAD:refs/heads/main'], { cwd: repo, env })
    await exec(join(bin, 'git'), ['push', remote, 'HEAD:refs/heads/main'], { cwd: repo, env })
    expect((await exec('git', ['ls-remote', remote], { env: gitEnv() })).stdout).toContain('refs/heads/main')
    // A commit on a detached HEAD reaches no local branch: the range must still cover it.
    await exec('git', ['-C', repo, 'checkout', '-q', '--detach'], { env: gitEnv() })
    writeFileSync(join(repo, 'note.txt'), 'CALLHOME\n')
    await exec('git', ['-C', repo, 'commit', '-q', '-am', 'detach the leak'], { env: gitEnv() })
    const detached = await exec(join(bin, 'git'), ['push', remote, 'HEAD:refs/heads/detached'], { cwd: repo, env }).catch(error => error as { code?: number; stderr?: string })
    expect(detached).toMatchObject({ code: 1 })
    expect(detached.stderr).toContain('gitleaks stopped this push')
    expect((await exec('git', ['ls-remote', remote], { env: gitEnv() })).stdout).not.toContain('refs/heads/detached')
  })
  it('parses global flags with separate values, and refuses repository-relocating pushes', async () => {
    const { remote, repo, env } = await secretRepo()
    const bin = workerBin(dir)
    rmSync(join(dir, 'scan-argv'), { force: true })
    // --config-env takes a separate value; the push is still scanned (a value mistook for the subcommand skips the scan).
    const viaConfigEnv = await exec(join(bin, 'git'), ['--config-env', 'x=NEVER_SET', 'push', remote, 'HEAD:refs/heads/main'], { cwd: repo, env }).catch(error => error as { code?: number; stderr?: string })
    expect(viaConfigEnv).toMatchObject({ code: 1 })
    expect(viaConfigEnv.stderr).toContain('gitleaks stopped this push')
    expect(readFileSync(join(dir, 'scan-argv'), 'utf8')).toContain('--log-opts=HEAD --branches --not --remotes')
    // A push that relocates its repository (--git-dir either form, or GIT_DIR) is refused rather than mis-scanned.
    const other = join(dir, 'other')
    await exec('git', ['init', '-q', other], { env: gitEnv() })
    await exec('git', ['-C', other, 'config', 'user.email', 't@example.invalid'], { env: gitEnv() })
    await exec('git', ['-C', other, 'config', 'user.name', 't'], { env: gitEnv() })
    writeFileSync(join(other, 'clean.txt'), 'ok\n')
    await exec('git', ['-C', other, 'add', '.'], { env: gitEnv() })
    await exec('git', ['-C', other, 'commit', '-q', '-m', 'clean'], { env: gitEnv() })
    const relocated = await exec(join(bin, 'git'), [`--git-dir=${repo}/.git`, 'push', remote, 'HEAD:refs/heads/via-git-dir'], { cwd: other, env }).catch(error => error as { code?: number; stderr?: string })
    expect(relocated).toMatchObject({ code: 1 })
    expect(relocated.stderr).toContain('relocates its repository')
    const viaEnv = await exec(join(bin, 'git'), ['push'], { cwd: other, env: { ...env, GIT_DIR: `${repo}/.git` } }).catch(error => error as { code?: number; stderr?: string })
    expect(viaEnv).toMatchObject({ code: 1 })
    expect(viaEnv.stderr).toContain('relocates its repository')
    expect((await exec('git', ['ls-remote', remote], { env: gitEnv() })).stdout).not.toContain('via-git-dir')
  })
  it('passes other git subcommands through unscanned, resolves -C, and fails closed outside a repository', async () => {
    const { remote, repo, env } = await secretRepo()
    const bin = workerBin(dir)
    rmSync(join(dir, 'scan-argv'), { force: true })
    await exec(join(bin, 'git'), ['status'], { cwd: repo, env })
    await exec(join(bin, 'git'), ['log', '--oneline'], { cwd: repo, env })
    await exec(join(bin, 'git'), ['-C', repo, 'status'], { cwd: dir, env })
    expect(existsSync(join(dir, 'scan-argv'))).toBe(false)
    // A -C push from outside the repository still scans the -C repository and blocks its secret.
    const viaC = await exec(join(bin, 'git'), ['-C', repo, 'push', remote, 'HEAD:refs/heads/main'], { cwd: dir, env }).catch(error => error as { code?: number; stderr?: string })
    expect(viaC).toMatchObject({ code: 1 })
    expect(viaC.stderr).toContain('gitleaks stopped this push')
    // With no -C and no repository at the caller's directory, the push is refused unscanned rather than passed.
    const outside = await exec(join(bin, 'git'), ['push'], { cwd: join(dir, 'real'), env }).catch(error => error as { code?: number; stderr?: string })
    expect(outside).toMatchObject({ code: 1 })
    expect(outside.stderr).toContain('no repository resolves for this push; refusing to push unscanned')
  })
  it('names the missing-gitleaks remedy when the binary drifted away after setup, not the secrets message', async () => {
    const { remote, repo, env } = await secretRepo()
    const bin = workerBin(dir)
    rmSync(join(dir, 'scan-argv'), { force: true })
    // Post-setup drift: a PATH with git but no gitleaks anywhere.
    const drift = { ...env, PATH: [bin, '/usr/bin', '/bin'].join(':') }
    const missing = await exec(join(bin, 'git'), ['push', remote, 'HEAD:refs/heads/main'], { cwd: repo, env: drift }).catch(error => error as { code?: number; stderr?: string })
    expect(missing).toMatchObject({ code: 1 })
    expect(missing.stderr).toContain('gitleaks is missing or too old on PATH')
    expect(missing.stderr).toContain('install a current v8')
    expect(missing.stderr).not.toContain('remove the secret(s) it names')
    expect((await exec('git', ['ls-remote', remote], { env: gitEnv() })).stdout.trim()).toBe('')
  })
  it('resolves the scan root through every -C in order, matching git\'s own stacking', async () => {
    const { remote, repo, env } = await secretRepo()
    const bin = workerBin(dir)
    rmSync(join(dir, 'scan-argv'), { force: true })
    // git -C <repo> -C . pushes the repository at <repo>: the second -C is relative to the first, and
    // resolving only the last -C from the caller's directory would find no repository (a false refusal).
    const stacked = await exec(join(bin, 'git'), ['-C', repo, '-C', '.', 'push', remote, 'HEAD:refs/heads/main'], { cwd: dir, env }).catch(error => error as { code?: number; stderr?: string })
    expect(stacked).toMatchObject({ code: 1 })
    expect(stacked.stderr).toContain('gitleaks stopped this push')
    expect(readFileSync(join(dir, 'scan-argv'), 'utf8')).toContain('--log-opts=HEAD --branches --not --remotes')
    // A -C chain that leads nowhere fails closed, as git itself fails on a bad -C.
    const nowhere = await exec(join(bin, 'git'), ['-C', repo, '-C', 'missing-directory', 'push', remote, 'HEAD:refs/heads/main'], { cwd: dir, env }).catch(error => error as { code?: number; stderr?: string })
    expect(nowhere).toMatchObject({ code: 1 })
    expect(nowhere.stderr).toContain('no repository resolves for this push; refusing to push unscanned')
    expect((await exec('git', ['ls-remote', remote], { env: gitEnv() })).stdout.trim()).toBe('')
  })
  it('passes the repository\'s .gitleaks.toml as a separate --config word, and only when the file exists', async () => {
    const { remote, repo, env } = await secretRepo()
    const bin = workerBin(dir)
    rmSync(join(dir, 'scan-argv'), { force: true })
    writeFileSync(join(repo, 'note.txt'), 'clean\n')
    await exec('git', ['-C', repo, 'add', '.'], { env: gitEnv() })
    await exec('git', ['-C', repo, 'commit', '-q', '--amend', '-m', 'clean note'], { env: gitEnv() })
    await exec(join(bin, 'git'), ['push', remote, 'HEAD:refs/heads/main'], { cwd: repo, env })
    expect(readFileSync(join(dir, 'scan-argv'), 'utf8')).not.toContain('--config')
    // The repository's own configuration joins the scan as two words, and the push still passes.
    writeFileSync(join(repo, '.gitleaks.toml'), '[rules]\n')
    await exec(join(bin, 'git'), ['push', remote, 'HEAD:refs/heads/main'], { cwd: repo, env })
    const argv = readFileSync(join(dir, 'scan-argv'), 'utf8')
    expect(argv).toContain('--config .gitleaks.toml')
    expect(argv).toContain('--redact')
    expect((await exec('git', ['ls-remote', remote], { env: gitEnv() })).stdout).toContain('refs/heads/main')
  })
  it('refuses gc repo sync, which would deliver content without a scanned push', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    await expect(exec(join(workerBin(dir), 'gc'), ['repo', 'sync', '--target-repo', 'x/y'])).rejects.toMatchObject({ code: 1,
      stderr: 'gc repo sync delivers content without a scanned push; use git push, which dsh-superagent scans for secrets.\n' })
    // Global flags before the subcommand must not slip the refusal.
    await expect(exec(join(workerBin(dir), 'gc'), ['--no-interactive', 'repo', 'sync'])).rejects.toMatchObject({ code: 1,
      stderr: 'gc repo sync delivers content without a scanned push; use git push, which dsh-superagent scans for secrets.\n' })
  })
  it('replace only what dsh-superagent wrote and refuse anything else in its places', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli'])
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual(['gc', 'gh', 'git', 'lark-cli'])
    // A file that merely contains the marker on a later line, a symlink to a shim, and a foreign gitconfig are all rejected.
    writeFileSync(join(workerBin(dir), 'notes'), `notes\nmore\n${readFileSync(join(workerBin(dir), 'gh'), 'utf8').split('\n')[1]}\n`)
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${join(workerBin(dir), 'notes')} was not written by dsh-superagent`)
    rmSync(join(workerBin(dir), 'notes'))
    symlinkSync(join(workerBin(dir), 'gh'), join(workerBin(dir), 'link'))
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow('link was not written by dsh-superagent')
    rmSync(join(workerBin(dir), 'link'))
    writeFileSync(workerGitConfig(dir), '[user]\n\tname = someone\n')
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${workerGitConfig(dir)} was not written by dsh-superagent`)
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toBe('[user]\n\tname = someone\n')
  })
  it('replaces the files it wrote under the project\'s earlier names', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli', 'older-cli'])
    const legacy = (file: string, name: string) => writeFileSync(file, readFileSync(file, 'utf8').replace('Written by dsh-superagent', `Written by ${name}`))
    legacy(join(workerBin(dir), 'old-cli'), 'dsh-tag'); legacy(join(workerBin(dir), 'older-cli'), 'dsh-freelancer'); legacy(workerGitConfig(dir), 'dsh-go')
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual(['gc', 'gh', 'git', 'lark-cli'])
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toContain('Written by dsh-superagent')
  })
})

describe('agent git configuration', () => {
  it('ignores the operator\'s global and system git configuration, also after DSH drops credential-shaped variables', async () => {
    const home = join(dir, 'home'); mkdirSync(home)
    // Operator configuration that rewrites HTTPS to SSH, enables commit signing, and sets a credential helper.
    writeFileSync(join(home, '.gitconfig'), '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n[commit]\n\tgpgsign = true\n[credential]\n\thelper = osxkeychain\n')
    const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github!, cli: '/opt/agent tools/gh' } })
    await writeEnvironment(deployment, [])
    // Operator identity variables and git's fallback from the OS username must not apply to worker commits.
    const env = workerEnv({ PATH: process.env.PATH, HOME: home, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.abbrev', GIT_CONFIG_VALUE_0: '12', GIT_AUTHOR_NAME: 'Operator', GIT_COMMITTER_EMAIL: 'operator@example.com', ...agentVariables(dir) })
    const git = async (...args: string[]): Promise<string> => (await exec('git', args, { cwd: dir, env })).stdout.trim()
    await git('init', '-q', 'repo')
    await exec('git', ['-C', 'repo', 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { cwd: dir, env })
    expect(await git('-C', 'repo', 'remote', 'get-url', '--push', 'origin')).toBe('https://github.com/acme/widgets.git')
    expect(await git('config', '--show-origin', '--get-all', 'credential.https://github.com.helper')).toBe(`file:${workerGitConfig(dir)}\t${credentialHelper('/opt/agent tools/gh')}`)
    expect(await git('config', '--get-all', 'credential.helper')).toBe('')
    await expect(git('config', 'commit.gpgsign')).rejects.toThrow()
    await expect(git('config', 'core.abbrev')).rejects.toThrow()
    expect(env).not.toHaveProperty('GIT_AUTHOR_NAME')
    expect(env).not.toHaveProperty('GIT_COMMITTER_EMAIL')
    await expect(git('-C', 'repo', 'commit', '--allow-empty', '-q', '-m', 'without identity')).rejects.toMatchObject({ stderr: expect.stringContaining('no email was given') })
    await git('-C', 'repo', '-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', 'commit', '--allow-empty', '-q', '-m', 'with identity')
    expect(await git('-C', 'repo', 'log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('Alice <alice@example.com> / Alice <alice@example.com>')
  })
})

it('fails instead of asking the operator\'s askpass helpers when the agent\'s credential helper has no answer', async () => {
  const log = join(dir, 'asked')
  const askpass = program(join(dir, 'askpass'), `echo asked >> ${log}; echo operator-secret`)
  const agent = program(join(dir, 'real', 'gh'), 'exit 0')
  const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github!, cli: agent } })
  await writeEnvironment(deployment, [])
  const env = workerEnv({ PATH: process.env.PATH, HOME: dir, GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, ...agentVariables(dir) })
  await exec('git', ['init', '-q', 'repo'], { cwd: dir, env })
  await exec('git', ['-C', 'repo', 'config', 'core.askPass', askpass], { cwd: dir, env })
  const fill = exec('git', ['-C', 'repo', 'credential', 'fill'], { cwd: dir, env, timeout: 10_000 })
  fill.child.stdin?.end('protocol=https\nhost=github.com\n\n')
  await expect(fill).rejects.toMatchObject({ stderr: expect.stringContaining('terminal prompts disabled') })
  expect(() => readFileSync(log, 'utf8')).toThrow()
})

it('removes every spelling of a directory from PATH and keeps the other entries', () => {
  mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true })
  symlinkSync(join(dir, 'state'), join(dir, 'link'))
  const bin = join(dir, 'state', 'worker-bin')
  expect(withoutDirectory([`${bin}/`, join(dir, 'link', 'worker-bin'), '/usr/bin', 'node_modules/.bin'].join(':'), bin)).toBe('/usr/bin:node_modules/.bin')
})

/** Minimal SubprocessRuntime backed by child_process.spawn with an isolated global git config. */
const subprocess = (config: string): SubprocessRuntime => ({
  spawn: ({ argv, cwd }: { argv: readonly string[]; cwd: string }) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: gitEnv({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' }) })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise(resolve => child.on('close', code => resolve({ exitCode: code, signal: null })))
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime
describe('the gitleaks setup probe', () => {
  const probe = (gitleaksOnPath: boolean) => {
    const deployment = testDeployment({ stateDir: dir })
    const answer = (stdout: string) => ({ done: Promise.resolve({ exitCode: 0 }),
      collected: { stdout: { readFrom: () => ({ text: stdout }) }, stderr: { readFrom: () => ({ text: '' }) } } })
    const helpers = (cli: string): string => [`file:${workerGitConfig(dir)}`, credentialHelper(cli), ''].join('\0')
    return { spawn: vi.fn((args: { argv: string[] }) => {
      if (args.argv[0] === 'gitleaks') {
        if (!gitleaksOnPath) throw new Error('spawn gitleaks ENOENT')
        return answer('')
      }
      const cli = args.argv.includes('credential.https://github.com.helper') ? deployment.github!.cli : deployment.gitcode.cli
      return answer(helpers(cli))
    }) } as unknown as SubprocessRuntime
  }
  it('fails setup with gitleaksMissing when the scan invocation cannot run, and passes when it can', async () => {
    const deployment = testDeployment({ stateDir: dir })
    await expect(verifyEnvironment(deployment, probe(false), new AbortController().signal)).rejects.toMatchObject({ place: 'deployment', code: 'gitleaksMissing' })
    const working = probe(true)
    await expect(verifyEnvironment(deployment, working, new AbortController().signal)).resolves.toBeUndefined()
    expect(working.spawn).toHaveBeenCalledWith(expect.objectContaining({ argv: ['gitleaks', 'detect', '--source', '.', '--config', 'x', '--redact', '--log-opts=x', '--help'] }))
  })
})

describe('ticket directory check', () => {
  const signal = new AbortController().signal
  const env = () => gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' })
  const git = (...args: string[]) => exec('git', args, { cwd: dir, env: env() })
  const check = (directory: string) => verifyDirectory(join(dir, directory), subprocess(join(dir, 'global')), signal)
  beforeEach(() => { writeFileSync(join(dir, 'global'), '[credential]\n\thelper = global-helper\n') })
  it('passes a directory whose repository adds no credentials, and one outside any repository', async () => {
    await git('init', '-q', 'repo')
    await expect(check('repo')).resolves.toBeUndefined()
    // When no config key matches at all, git config --get-regexp exits with status 1.
    writeFileSync(join(dir, 'global'), '')
    await expect(check('real')).resolves.toBeUndefined()
  })
  it('names the credential settings of the repository\'s own configuration', async () => {
    await git('init', '-q', 'repo')
    await git('-C', 'repo', 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic x')
    await expect(check('repo')).rejects.toThrow('sets http.https://github.com/.extraheader')
  })
  it('fails when git cannot read the repository\'s configuration, instead of passing it', async () => {
    await git('init', '-q', 'repo')
    writeFileSync(join(dir, 'repo', '.git', 'config'), '[core\n')
    await expect(check('repo')).rejects.toThrow(/bad config/)
  })
  it('reports a failed command\'s exit status', async () => {
    const failing = ['sh', '-c', 'echo nope >&2; exit 3']
    const error = await runAsWorker(subprocess(join(dir, 'global')), failing, dir, signal).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CliError)
    expect(error).toMatchObject({ message: 'nope', exitCode: 3 })
  })
})

describe('the repository the host\'s environment names', () => {
  it('is left alone by the tests\' git and named in no worker\'s environment, as when they run inside `git rebase --exec`', async () => {
    // A scratch repository stands for the one under test, which `git rebase --exec` names in GIT_DIR and GIT_WORK_TREE.
    await exec('git', ['init', '-q', 'scratch'], { cwd: dir, env: gitEnv() })
    const config = () => readFileSync(join(dir, 'scratch', '.git', 'config'), 'utf8')
    const before = config()
    vi.stubEnv('GIT_DIR', join(dir, 'scratch', '.git')); vi.stubEnv('GIT_WORK_TREE', join(dir, 'scratch'))
    // The operator's limit on git's search for a repository names none, and stays.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dir)
    try {
      // What the tests do: a repository of their own, checked as a ticket directory.
      await exec('git', ['init', '-q', 'repo'], { cwd: dir, env: gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' }) })
      writeFileSync(join(dir, 'global'), '')
      await expect(verifyDirectory(join(dir, 'repo'), subprocess(join(dir, 'global')), new AbortController().signal)).resolves.toBeUndefined()
      expect(readdirSync(join(dir, 'repo'))).toContain('.git')
      expect(config()).toBe(before)
      // The worker environment, which workers' shells and the host's own commands get, names no repository.
      const env = workerEnv({ ...process.env, ...agentVariables(dir) })
      for (const name of GIT_LOCATION) expect(env, name).not.toHaveProperty(name)
      expect(env.GIT_CEILING_DIRECTORIES).toBe(dir)
    } finally { vi.unstubAllEnvs() }
  })
})

describe('gitcode worker environment', () => {
  it('writes a gc shim to the deployment account and credentials for the gitcode host', async () => {
    const gc = program(join(dir, 'gc-agent'), 'echo gc "$@"')
    await writeEnvironment(testDeployment({ stateDir: dir, gitcode: { ...testDeployment().gitcode, cli: gc } }), [])
    const bin = workerBin(dir)
    expect((await exec(join(bin, 'gc'), ['api', 'user'])).stdout).toBe('gc api user\n')
    const config = readFileSync(workerGitConfig(dir), 'utf8')
    expect(config).toContain(`[credential "https://gitcode.com"]\n\thelper = "${credentialHelper(gc)}"`)
    expect(config).toContain('[url "https://gitcode.com/"]\n\tinsteadOf = git@gitcode.com:\n\tinsteadOf = ssh://git@gitcode.com/')
  })
  it('keeps the gitcode credentials when the optional GitHub account is unset, and fails its gh shim', async () => {
    const gc = program(join(dir, 'gc-agent'), 'echo gc "$@"')
    await writeEnvironment(testDeployment({ stateDir: dir, gitcode: { ...testDeployment().gitcode, cli: gc }, github: undefined }), [])
    const bin = workerBin(dir)
    await expect(exec(join(bin, 'gh'), ['api', 'user'])).rejects.toMatchObject({ code: 1, stderr: 'gh is unavailable: this installation has no optional GitHub account.\n' })
    expect(configOf(dir)).not.toContain('github.com')
    expect(configOf(dir)).toContain('gitcode.com')
  })
  it('strips the CLI\'s own credential-shaped variables from the worker environment', () => {
    const stripped = agentVariables(dir)
    expect(stripped).toMatchObject({ GC_TOKEN: undefined, GITCODE_TOKEN: undefined })
  })
  it('keeps gc working when the blocked commands name it, like every command workers need', async () => {
    const gc = program(join(dir, 'gc-agent'), 'echo gc "$@"')
    await writeEnvironment(testDeployment({ stateDir: dir, gitcode: { ...testDeployment().gitcode, cli: gc } }), ['gc'])
    const bin = workerBin(dir)
    expect((await exec(join(bin, 'gc'), ['api', 'user'])).stdout).toBe('gc api user\n')
  })
})
const configOf = (root: string): string => readFileSync(workerGitConfig(root), 'utf8')
