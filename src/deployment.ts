/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { SetupError } from './setup.ts'
import { sameName } from './infra/text.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs } = config
  return { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }
}

export const GithubAccountsSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  cli: z.string().trim().default(''),
})
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Optional GitCode agent account, resolved like the Feishu bot: present only when the source names a repository and a CLI. */
export const GitcodeAccountSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  cli: z.string().trim().default(''),
})
export interface GitcodeAccount { cli: string; login: string; repository: string; email: string }
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = {
  github: Object.keys(GithubAccountsSchema.shape), feishu: Object.keys(FeishuBotSchema.shape), gitcode: Object.keys(GitcodeAccountSchema.shape),
}

export interface Deployment extends Machine {
  /** The repository the GitCode Source watches: the deployment's canonical GitCode full name. */
  repository: string
  /** The mandatory GitCode agent account the deployment runs as. */
  gitcode: GitcodeAccount
  /** The optional GitHub account, for the disabled GitHub watch's card; failures never block the backbone. */
  github?: GithubAccount
  feishu?: FeishuBot
}
/** The optional GitHub account: identity and the commit-email construction its kind's environment still names. */
export interface GithubAccount { cli: string; login: string; noreply: string }
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate } }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return argv => runAsWorker(subprocess, ['env', `PATH=${path}`, ...argv], cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/**
 * Verify the optional GitHub account CLI. Unset means the GitHub Source is off or unconfigured, which is not an error;
 * a configured CLI that fails throws a setup error placed on the GitHub Source and never blocks the GitCode backbone.
 */
export async function resolveGithubAccount(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<GithubAccount | undefined> {
  const accounts = GithubAccountsSchema.parse(github ?? {})
  if (!accounts.cli) return undefined
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(machine.stateDir)) } catch (error) { throw new SetupError('githubCliFailed', { output: reason(error) }) }
  const text = await probe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('githubCliFailed', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('githubNoAccount')
  return { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}

// The account check and the commit-identity email are separate: a reported login without a usable email is its own
// problem (the operator fixes the account's profile), not "the CLI did not report an account".
const GitcodeAccount = z.object({ login: z.string().min(1) })
const GitcodeEmail = z.object({ login: z.string().min(1), email: z.string().min(3) })
const Collaborators = z.array(z.looseObject({ login: z.string(), access_level: z.number() }))
const GitcodeRepoName = z.object({ full_name: z.string().min(1) })
/**
 * Verify the agent's GitCode CLI identity, resolve the canonical repository name (logins and repository paths resolve
 * case-insensitively, so the canonical form from the API matches later events), and check the account's collaborator
 * `access_level` grants push (Developer is 30, Owner is 50; the platform exposes no `permissions` on the repository
 * object). Both fields are mandatory: an unset repository or CLI is a setup problem, not a skipped Source. The email is
 * the account's own, read once for commit identity and never printed anywhere else.
 */
export async function resolveGitcodeDeployment(machine: Machine, config: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<Deployment> {
  const { stateDir } = machine
  const accounts = GitcodeAccountSchema.parse(config ?? {})
  const remote = accounts.repository
  if (!remote) throw new SetupError('gitcodeRepositoryUnset')
  if (!accounts.cli) throw new SetupError('gitcodeCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('gitcodeCliMissing', { output: reason(error) }) }
  const reported = await probe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('gitcodeCliFailed', { output: reason(error) }) })
  const user = parsed(GitcodeAccount, reported)
  if (!user) throw new SetupError('gitcodeNoAccount')
  const identified = parsed(GitcodeEmail, reported)
  if (!identified) throw new SetupError('gitcodeNoEmail', { account: user.login })
  const canonical = parsed(GitcodeRepoName, await probe([cli, 'api', `repos/${remote}`]).catch((error: unknown) => {
    throw new SetupError('gitcodeRepositoryUnreadable', { account: user.login, repository: remote, output: reason(error) })
  }))
  if (!canonical) throw new SetupError('gitcodeRepositoryUnreported', { repository: remote })
  const repository = canonical.full_name
  // The collaborators table paginates (v5 serves 10 per page by default); read every page until a short one, so a
  // member beyond the first page is not misreported as no push access (#35). A page that fails to parse reports the
  // repository unreadable (#3) — an unreadable answer never becomes "no push permission".
  const members: z.infer<typeof Collaborators> = []
  for (let page = 1;; page++) {
    const batch = parsed(Collaborators, await probe([cli, 'api', `repos/${repository}/collaborators?per_page=100&page=${page}`]).catch((error: unknown) => {
      throw new SetupError('gitcodeRepositoryUnreadable', { account: user.login, repository, output: reason(error) })
    }))
    if (!batch) throw new SetupError('gitcodeRepositoryUnreadable', { account: user.login, repository })
    members.push(...batch)
    if (batch.length < 100) break
  }
  const access = members.find(member => sameName(member.login, user.login))
  if (!access || access.access_level < 30) throw new SetupError('gitcodeRepositoryReadOnly', { account: user.login, repository })
  return { ...machine, repository, gitcode: { cli, login: user.login, repository, email: identified.email } }
}
