/**
 * Process environment and CLI shims that bind git, gc, gh, and lark-cli to the deployment's accounts and block disallowed commands.
 * Variables read by workers avoid `KEY|PASSWORD|SECRET|TOKEN` in their names because DSH strips credential-shaped variables from child environments.
 * Provides default-path guardrails rather than an OS-level security boundary, as workers run under the operator's OS user.
 */
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import type { SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Deployment } from '../deployment.ts'
import { SetupError } from '../setup.ts'
import { CliError } from './commands.ts'

const MARKER = '# Written by dsh-superagent on every start; edits are lost.'
/** Markers of files written under the project's earlier names (`dsh-tag`, `dsh-go`, `dsh-freelancer`), which `dsh-superagent` owns and replaces too. */
const LEGACY_MARKERS = ['dsh-tag', 'dsh-go', 'dsh-freelancer'].map(name => `# Written by ${name} on every start; edits are lost.`)
/** Commands workers need, which `blockedCommands` cannot block: the shims and git. */
export const WORKER_COMMANDS: readonly string[] = ['gc', 'gh', 'git', 'lark-cli']
export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => join(stateDir, 'worker-gitconfig')
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const gitQuote = (value: string): string => `"${value.replace(/[\\"]/g, char => `\\${char}`)}"`
export const credentialHelper = (cli: string): string => `!${shellQuote(cli)} auth git-credential`

export function sameDirectory(a: string, b: string): boolean {
  const real = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  return real(a) === real(b)
}
export function withoutDirectory(path: string, dir: string): string {
  return path.split(delimiter).filter(entry => !sameDirectory(entry, dir)).join(delimiter)
}

/**
 * The variables that tell git which repository, work tree and index to act on. A host started inside git, such as by
 * `git rebase --exec`, passes them on, and a git started below it would act on that repository. GIT_CEILING_DIRECTORIES is
 * kept: it names no repository, and it stops git's search for one where the operator chose.
 */
export const GIT_LOCATION: readonly string[] = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']

/**
 * Returns environment variable overrides that strip ambient GitCode and GitHub tokens, interactive prompts, the repository the host's own
 * environment may name, and operator git identity/config overrides.
 */
export function agentVariables(stateDir: string): Record<string, string | undefined> {
  return {
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GC_TOKEN: undefined, GITCODE_TOKEN: undefined,
    // A worker's git finds the repository from its directory, never from the host's environment.
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1',
    // Clear environment git config overrides; configuration passed through the environment would otherwise reach every git command the agent runs.
    GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
    // When the credential helper has no answer, git must fail rather than prompt; `GIT_ASKPASS: ''` also overrides `core.askPass` and `SSH_ASKPASS`.
    GIT_ASKPASS: '', SSH_ASKPASS: undefined, GIT_TERMINAL_PROMPT: '0',
    // Clear operator commit identity variables; prompts specify commit identity and operator env vars would override what a worker sets.
    GIT_AUTHOR_NAME: undefined, GIT_COMMITTER_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_EMAIL: undefined,
  }
}

/** True when a regular file starts with the dsh-superagent marker in its first two lines; a symbolic link, directory, or other non-regular file never counts as written by dsh-superagent. */
async function written(file: string): Promise<boolean> {
  if (!(await lstat(file)).isFile()) return false
  const head = (await readFile(file, 'utf8')).split('\n', 2)
  return [MARKER, ...LEGACY_MARKERS].some(marker => head.includes(marker))
}
async function own(file: string, text: string, mode = 0o644): Promise<void> {
  let foreign = false
  try { foreign = !await written(file) } catch { /* The file does not exist yet. */ }
  if (foreign) throw new SetupError('foreignFile', { file })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, text, { mode })
  await rename(temporary, file)
}

/**
 * Atomically writes worker CLI shims and the isolated git configuration file into the state directory, refusing to overwrite foreign files.
 * Each shim strips the shim directory from PATH before exec so wrapper scripts resolving `gh` or `lark-cli` by name reach the real binary.
 */
export async function writeEnvironment(deployment: Pick<Deployment, 'stateDir' | 'repository' | 'gitcode' | 'github' | 'feishu'>, blockedCommands: readonly string[]): Promise<void> {
  const { stateDir, repository, github, feishu } = deployment
  const dir = workerBin(stateDir)
  await mkdir(dir, { recursive: true })
  const before = await readdir(dir)
  for (const name of before) { const file = join(dir, name); if (!await written(file)) throw new SetupError('foreignFile', { file }) }
  // Workers may be running concurrently: write each shim to a temp file and atomically rename it so no command ever resolves past the shim directory.
  const kept = new Set<string>()
  const shim = async (name: string, body: string): Promise<void> => {
    const temporary = join(dir, `.${name}.${process.pid}.tmp`)
    await writeFile(temporary, `#!/bin/sh\n${MARKER}\n${body}\n`, { mode: 0o755 })
    await rename(temporary, join(dir, name))
    kept.add(name)
  }
  const withoutShims = [
    `self=${shellQuote(dir)}`, 'rest=', 'IFS=:', 'set -f',
    'for entry in $PATH; do [ "$entry" = "$self" ] || rest="${rest:+$rest:}$entry"; done',
    'set +f', 'unset IFS', 'PATH=$rest', 'export PATH',
  ].join('\n')
  const run = (program: string): string => `${withoutShims}\nexec ${shellQuote(program)} "$@"`
  const fail = (message: string): string => `echo ${shellQuote(message)} >&2\nexit 1`
  // `gc repo sync` delivers content without a git push, which the secret scan below guards; refuse it and point at
  // the scanned path. Global flags may precede the subcommand, so the first two non-flag arguments name it.
  const noSync = `gcFirst= gcSecond=
for argument in "$@"; do
  case "$argument" in
    -*) continue ;;
  esac
  if [ -z "$gcFirst" ]; then gcFirst=$argument
  elif [ -z "$gcSecond" ]; then gcSecond=$argument; break
  fi
done
if [ "$gcFirst" = repo ] && [ "$gcSecond" = sync ]; then
  echo 'gc repo sync delivers content without a scanned push; use git push, which dsh-superagent scans for secrets.' >&2
  exit 1
fi
`
  // GitCode owns the backbone: the gc shim and its credential blocks are always written.
  await shim('gc', `${noSync}${run(deployment.gitcode.cli)}`)
  // Every worker push is scanned for secrets before it leaves the worker: gitleaks over the commits no remote has
  // (the union of HEAD and the local branches, so detached-HEAD work is covered too), with the repository's own
  // .gitleaks.toml as the only tuning surface. Not a git hook — a wrapper on PATH, so `--no-verify` does not bypass
  // it. A repository the shim cannot resolve — a missing gitleaks (refused with the install remedy, not the
  // secrets message), an unresolvable root, or a relocated repository (GIT_DIR, --git-dir, --work-tree: the scan
  // would see a different repository than the push) — refuses (fail closed). Root resolution walks every `-C` in
  // order, because git stacks them: a later `-C` can be relative to an earlier one.
  await shim('git', `${withoutShims}
subcommand= skip= relocate=
for argument in "$@"; do
  if [ "$skip" = 1 ]; then skip=; continue; fi
  case "$argument" in
    -C|-c|--config-env|--namespace) skip=1 ;;
    --git-dir|--work-tree) skip=1; relocate=1 ;;
    --git-dir=*|--work-tree=*) relocate=1 ;;
    -*) ;;
    *) subcommand=$argument; break ;;
  esac
done
if [ "$subcommand" = push ]; then
  if [ "$relocate" ] || [ -n "$GIT_DIR" ] || [ -n "$GIT_WORK_TREE" ]; then
    echo 'dsh-superagent: this push relocates its repository (GIT_DIR, --git-dir or --work-tree); dsh-superagent cannot scan it — run the push from inside the repository instead.' >&2
    exit 1
  fi
  if ! command -v gitleaks >/dev/null 2>&1; then
    echo 'dsh-superagent: gitleaks is missing or too old on PATH; install a current v8 (go install github.com/zricethezav/gitleaks/v8@latest, or a package manager) and push again — dsh-superagent scans every worker push with it.' >&2
    exit 1
  fi
  root=$( (
    skip= whose=
    for argument in "$@"; do
      if [ "$skip" = 1 ]; then
        if [ "$whose" = C ]; then cd "$argument" || exit 1; fi
        skip=; whose=; continue
      fi
      case "$argument" in
        -C) skip=1; whose=C ;;
        -c|--config-env|--namespace|--git-dir|--work-tree) skip=1; whose=other ;;
        -*) whose= ;;
        *) break ;;
      esac
    done
    git rev-parse --show-toplevel
  ) 2>/dev/null) || root=
  if [ -z "$root" ]; then
    echo 'dsh-superagent: no repository resolves for this push; refusing to push unscanned.' >&2
    exit 1
  fi
  if ! (cd "$root" && { config=
    [ -f .gitleaks.toml ] && config='--config .gitleaks.toml'
    gitleaks detect --source . $config --redact --log-opts='HEAD --branches --not --remotes'
  }); then
    echo 'dsh-superagent: gitleaks stopped this push: remove the secret(s) it names from these commits and push again.' >&2
    echo "A false positive belongs in the repository's .gitleaks.toml; never bypass the scan." >&2
    exit 1
  fi
fi
exec git "$@"`)
  // The optional GitHub account keeps its shims and git blocks only while it resolves.
  if (github) await shim('gh', run(github.cli))
  else await shim('gh', fail('gh is unavailable: this installation has no optional GitHub account.'))
  await shim('lark-cli', feishu ? run(feishu.cli) : fail('lark-cli is unavailable: this installation has no Feishu bot.'))
  for (const name of new Set(blockedCommands.filter(name => !WORKER_COMMANDS.includes(name)))) {
    await shim(name, fail(`${name} is blocked in this installation; use gc, which acts as ${deployment.gitcode.login}.`))
  }
  for (const name of before) if (!kept.has(name)) await unlink(join(dir, name))
  await own(workerGitConfig(stateDir), [
    MARKER,
    // Make git refuse to commit without an explicit identity set by the worker instead of guessing from the operator's OS user.
    '[user]', '\tuseConfigOnly = true',
    '[credential]', '\thelper =',
    // The gc credential helper is the atomgit-cli/cli#641 contract; until it ships, workers cannot push.
    '[credential "https://gitcode.com"]', `\thelper = ${gitQuote(credentialHelper(deployment.gitcode.cli))}`,
    '[url "https://gitcode.com/"]', '\tinsteadOf = git@gitcode.com:', '\tinsteadOf = ssh://git@gitcode.com/',
    ...github ? ['[credential "https://github.com"]', `\thelper = ${gitQuote(credentialHelper(github.cli))}`,
    '[url "https://github.com/"]', '\tinsteadOf = git@github.com:', '\tinsteadOf = ssh://git@github.com/'] : [],
    // Include Git LFS filters because the operator's global gitconfig (which usually holds them) is ignored.
    '[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true',
  ].join('\n') + '\n')
}

/** Applies environment overrides and prepends worker shims to `process.env.PATH`, returning a restore callback. */
export function applyEnvironment(variables: Record<string, string | undefined>, stateDir: string, path: string): () => void {
  const values = { ...variables, PATH: [workerBin(stateDir), path].join(delimiter) }
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]))
  const apply = (env: Record<string, string | undefined>): void => { for (const [name, value] of Object.entries(env)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } }
  apply(values)
  return () => { apply(previous) }
}

/** Spawns a command through the DSH subprocess runtime, which strips credential-shaped environment variables. */
export async function runAsWorker(subprocess: SubprocessRuntime, argv: string[], cwd: string, signal: AbortSignal, env?: Record<string, string>): Promise<string> {
  const handle = subprocess.spawn({ argv, cwd, graceMs: 2000, signal, ...env ? { env } : {}, stdio: { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 16 } } })
  const { exitCode } = await handle.done
  const read = (reader: SubprocessOutputReader | undefined): string => reader?.readFrom(0).text ?? ''
  if (exitCode === 0) return read(handle.collected.stdout)
  const ended = exitCode === null ? 'was stopped before it finished' : `exited with ${exitCode}`
  throw new CliError(read(handle.collected.stderr).trim() || `${argv.join(' ')} ${ended}`, undefined, exitCode ?? undefined)
}

/** Verifies that worker git invocations resolve the deployment's gitcode.com credential helper — and github.com's when the optional account is set. */
export async function verifyEnvironment(deployment: Pick<Deployment, 'gitcode' | 'github' | 'stateDir'>, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const { github, stateDir } = deployment
  // The git shim's scan invocation must parse before any ticket runs (cobra validates flags even with --help):
  // a missing or too-old gitleaks is a setup problem, not a mid-ticket push failure.
  await runAsWorker(subprocess, ['gitleaks', 'detect', '--source', '.', '--config', 'x', '--redact', '--log-opts=x', '--help'], stateDir,
    AbortSignal.any([signal, AbortSignal.timeout(60_000)])).catch(() => { throw new SetupError('gitleaksMissing') })
  // `-z` separates fields with NUL and never quotes paths.
  const expected = (host: string, cli: string): string[] => [`file:${workerGitConfig(stateDir)}`, credentialHelper(cli), '']
  const gitcodeHelpers = (await runAsWorker(subprocess, ['git', 'config', '-z', '--show-origin', '--get-all', 'credential.https://gitcode.com.helper'], stateDir, AbortSignal.any([signal, AbortSignal.timeout(60_000)])).catch(() => '')).split('\0')
  if (gitcodeHelpers.join('\0') !== expected('gitcode.com', deployment.gitcode.cli).join('\0')) throw new SetupError('gitTooOld')
  if (!github) return
  const helpers = (await runAsWorker(subprocess, ['git', 'config', '-z', '--show-origin', '--get-all', 'credential.https://github.com.helper'], stateDir, AbortSignal.any([signal, AbortSignal.timeout(60_000)])).catch(() => '')).split('\0')
  if (helpers.join('\0') !== expected('github.com', github.cli).join('\0')) throw new SetupError('gitTooOld')
}

/**
 * Verifies that a ticket directory's local or worktree git config defines no custom `credential.*` or `http.*extraheader`
 * keys, which the agent's git would read from the repository's own config and act on.
 */
export async function verifyDirectory(directory: string, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const keys = ['git', 'config', '-z', '--show-scope', '--get-regexp', '^(credential\\..*|http\\..*extraheader)$']
  // `git config --get-regexp` exits with code 1 when no keys match.
  const output = await runAsWorker(subprocess, keys, directory, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
    .catch((error: unknown) => { if (error instanceof CliError && error.exitCode === 1) return ''; throw error })
  const scoped = output.split('\0')
  const local = scoped.flatMap((scope, index) => index % 2 === 0 && (scope === 'local' || scope === 'worktree') ? [scoped[index + 1]!.split('\n')[0]!] : [])
  if (local.length) throw new Error(`The git configuration of the repository in ${directory} sets ${local.join(', ')}, which the agent's git would also read; remove them.`)
}
