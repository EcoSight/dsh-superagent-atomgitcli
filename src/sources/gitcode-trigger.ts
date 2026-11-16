/** GitCode v5 payload schemas, thread naming, and Trigger translation. Validated against captured fixtures. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'

export const SOURCE = 'gitcode'
/** v5 returns an issue's number as a string, a PR's (and a comment target's) as a number; both are per-repository. */
const numberish = z.union([z.string(), z.number()]).transform(value => String(value))
export const GitcodeUserSchema = z.looseObject({ login: z.string(), id: z.union([z.string(), z.number()]).nullish(), name: z.string().nullish() })
export type GitcodeUser = z.infer<typeof GitcodeUserSchema>
/**
 * A comment of an issue or a PR. The repo-wide issue-comment stream routes each item to its thread through
 * `target.issue.number` (per-issue and per-PR comment reads carry the same `target`); PR comments carry
 * `discussion_id` (the reply-group key). Inline comments come in two v5 forms: the review UI's adds `diff_file` with a numeric
 * `diff_position`, the diff view's is `comment_type: 'diff_comment'` with an object `diff_position` of new-side lines and no file.
 */
/** An inline comment's line: the review-UI form carries a number, the diff-view form an object of new-side lines. */
export const lineOf = (position: number | { start_new_line?: number | null; end_new_line?: number | null } | null | undefined): number | null =>
  typeof position === 'number' ? position : position?.end_new_line ?? position?.start_new_line ?? null

export const GitcodeCommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: GitcodeUserSchema,
  created_at: z.string().nullish(), updated_at: z.string().nullish(),
  discussion_id: z.string().nullish(), comment_type: z.string().nullish(),
  diff_file: z.string().nullish(),
  diff_position: z.union([z.number(), z.looseObject({ start_new_line: z.number().nullish(), end_new_line: z.number().nullish(), position_type: z.string().nullish() })]).nullish(),
  resolved: z.boolean().nullish(),
  target: z.looseObject({
    issue: z.looseObject({ id: z.number().nullish(), title: z.string().nullish(), number: numberish.nullish() }).nullish(),
  }).nullish(),
})
export type GitcodeComment = z.infer<typeof GitcodeCommentSchema>
/** An Issue as the v5 issues list and detail endpoints return it; `number` is a string, and PRs never appear among issues. */
export const GitcodeIssueSchema = z.looseObject({
  id: z.number(), number: numberish, title: z.string(), state: z.string(),
  body: z.string().nullish(), user: GitcodeUserSchema, created_at: z.string().nullish(), updated_at: z.string().nullish(),
  html_url: z.string(),
})
export type GitcodeIssue = z.infer<typeof GitcodeIssueSchema>
/** A pull request; `state` is open/closed/merged (merged is a distinct state), and the web URL uses /merge_requests/<n>. */
export const GitcodePullSchema = z.looseObject({
  id: z.number(), number: numberish, iid: z.number().nullish(), title: z.string(), state: z.string(),
  body: z.string().nullish(), user: GitcodeUserSchema, created_at: z.string().nullish(), updated_at: z.string().nullish(),
  closed_at: z.string().nullish(), merged_at: z.string().nullish(), draft: z.boolean().nullish(), html_url: z.string(),
  head: z.looseObject({ ref: z.string().nullish(), sha: z.string().nullish(),
    repo: z.looseObject({ full_name: z.string().nullish() }).nullish() }).nullish(),
  base: z.looseObject({ ref: z.string().nullish(),
    repo: z.looseObject({ full_name: z.string().nullish() }).nullish() }).nullish(),
})
export type GitcodePull = z.infer<typeof GitcodePullSchema>
/** A repository object; the canonical `full_name` resolves case differences (login and path lookups are case-insensitive). */
export const GitcodeRepoSchema = z.looseObject({
  full_name: z.string(), default_branch: z.string().nullish(), ssh_url_to_repo: z.string().nullish(),
})
export type GitcodeRepo = z.infer<typeof GitcodeRepoSchema>
/** Thread ids: `issue:<number>` / `pull:<number>`; the full Thread keys are `gitcode:issue:<n>` / `gitcode:pull:<n>`. */
export const threadId = (kind: 'issue' | 'pull', number: string | number): string => `${kind}:${number}`

/** The web page of an Issue (`/issues/<n>`) or a pull request (`/merge_requests/<n>`). */
export const gitcodePage = (repository: string, kind: 'issue' | 'pull', number: string | number): string =>
  `https://gitcode.com/${repository}/${kind === 'pull' ? 'merge_requests' : 'issues'}/${number}`
/** Parses a web (`gitcode.com/<o>/<r>/issues|merge_requests/<n>`) or v5 API (`api.gitcode.com/api/v5/repos/<o>/<r>/issues|pulls/<n>`) URL. */
export function gitcodeAddress(url: string, repository: string): { kind: 'issue' | 'pull'; number: string } | undefined {
  const match = /^https:\/\/(?:api\.gitcode\.com\/api\/v5\/repos|gitcode\.com)\/([^/]+\/[^/]+)\/(issues|merge_requests|pulls)\/(\d+)\/?$/i.exec(url)
  if (!match || !sameName(match[1]!, repository)) return undefined
  return { kind: match[2]!.toLowerCase() === 'issues' ? 'issue' : 'pull', number: match[3]! }
}
/** GitCode reply address: an issue or PR conversation, or a PR discussion when `discussionId` names one. */
export const gitcodeChannel = (kind: 'issue' | 'pull', number: string | number, discussionId?: string): ChannelRef =>
  ({ source: SOURCE, thread: `${SOURCE}:${threadId(kind, number)}`,
    address: { kind, number: String(number), ...(discussionId ? { discussionId } : {}) } })
export const mentions = (text: string, login: string): boolean =>
  new RegExp(`(?:^|[^a-zA-Z0-9_@])@${escapeRegExp(login)}(?![a-zA-Z0-9_-])`, 'i').test(text)
/**
 * GitCode exposes no bot marker in payloads (`user.type` is empty for robots too), so everyone but the agent's own
 * account reads as human; the operator's `policy.bots` list keeps robot senders to inferred candidacy.
 */
const author = (user: { login: string }, agent: string, at: string): Pick<Trigger, 'actor' | 'human' | 'at'> =>
  ({ actor: { source: SOURCE, id: user.login }, human: !sameName(user.login, agent), at })

/** The Trigger of a newly opened Issue's title and body; its id is stable, so already-stored bodies are not re-ingested. */
export function issueTrigger(issue: GitcodeIssue, agent: string): Trigger {
  return { id: key('gitcode-issue', String(issue.number)), source: SOURCE,
    threads: [{ source: SOURCE, id: threadId('issue', issue.number) }],
    ...author(issue.user, agent, issue.created_at ?? new Date().toISOString()),
    text: `${issue.title}\n\n${issue.body ?? ''}`,
    ...(mentions(issue.body ?? '', agent) ? { addressed: 'mention' as const } : {}),
    channel: gitcodeChannel('issue', issue.number), url: issue.html_url,
    meta: { kind: 'issue', number: String(issue.number), title: issue.title } }
}
/** The Trigger of a newly opened pull request's title and description; issue and pull numbers never collide in the thread key. */
export function pullTrigger(pull: GitcodePull, agent: string): Trigger {
  return { id: key('gitcode-pull', String(pull.number)), source: SOURCE,
    threads: [{ source: SOURCE, id: threadId('pull', pull.number) }],
    ...author(pull.user, agent, pull.created_at ?? new Date().toISOString()),
    text: `${pull.title}\n\n${pull.body ?? ''}`,
    ...(mentions(pull.body ?? '', agent) ? { addressed: 'mention' as const } : {}),
    channel: gitcodeChannel('pull', pull.number), url: pull.html_url,
    meta: { kind: 'pull', number: String(pull.number), prAuthor: pull.user.login, title: pull.title } }
}
/** Builds a trigger for a comment; `updated_at` versions the id, so an edit is a new event. */
export function commentTrigger(comment: GitcodeComment, ref: { kind: 'issue' | 'pull'; number: string | number; discussionId?: string }, agent: string): Trigger {
  const at = comment.updated_at ?? comment.created_at ?? new Date().toISOString()
  const line = lineOf(comment.diff_position)
  const place = comment.diff_file ? `${comment.diff_file}${line != null ? `:${line}` : ''}` : ''
  return { id: key('gitcode-comment', String(comment.id), comment.updated_at ?? ''), source: SOURCE,
    threads: [{ source: SOURCE, id: threadId(ref.kind, ref.number) }],
    ...author(comment.user, agent, at),
    text: [place, comment.body ?? ''].filter(Boolean).join('\n\n'),
    ...(mentions(comment.body ?? '', agent) ? { addressed: 'mention' as const } : {}),
    channel: gitcodeChannel(ref.kind, ref.number, ref.discussionId ?? comment.discussion_id ?? undefined),
    meta: { kind: ref.kind, number: String(ref.number), commentId: comment.id,
      ...(comment.discussion_id ? { discussionId: comment.discussion_id } : {}),
      ...comment.diff_file ? { path: comment.diff_file, line } : {} } }
}

/** A pipeline run as the Actions run list returns it; `status` spans COMPLETED/RUNNING/FAILED/CANCELED/IGNORED/PAUSED/SUSPEND. */
export const GitcodeRunSchema = z.looseObject({
  workflow_run_id: z.string(), workflow_id: z.string(), workflow_name: z.string().nullish(),
  status: z.string(), event: z.string().nullish(), head_branch: z.string().nullish(),
  head_sha: z.string().nullish(), run_number: z.number() })
export type GitcodeRun = z.infer<typeof GitcodeRunSchema>
/** A workflow job of a pipeline run; a FAILED run's failed jobs are the pipeline's failing checks, its steps name where. */
export const GitcodeJobSchema = z.looseObject({ id: z.string(), name: z.string(), status: z.string(),
  steps: z.array(z.looseObject({ name: z.string().nullish(), status: z.string().nullish() })).nullish() })
export type GitcodeJob = z.infer<typeof GitcodeJobSchema>
/** One workflow's failing jobs, as a branch-CI summary and trigger text name them. */
export type CiFailure = { workflow: string; runNumber: number; runId: string; jobs: { name: string; id: string }[] }

/** The web page of a commit (`/commits/detail/<sha>`), the link a branch-CI trigger carries. */
export const gitcodeCommit = (repository: string, sha: string): string => `https://gitcode.com/${repository}/commits/detail/${sha}`

/**
 * Builds a trigger for a default-branch CI transition; default-branch CI has no sender to reply to, so it has no
 * `channel`, and its Thread (`ci:<branch>`) has no Issue or pull to read — the Trigger text is the message.
 */
export function branchCiTrigger(branch: string, sha: string, revision: number, run: { number: number; id: string } | undefined,
  summary: string, url: string): Trigger {
  return { id: key('gitcode-ci', `branch:${branch}`, String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: `ci:${branch}` }], actor: { source: SOURCE, id: '' }, human: false,
    at: new Date().toISOString(), text: summary, url,
    // Without a run at the branch head the run fields are omitted rather than dead ids a consumer would render.
    meta: { ci: true, branch, sha, revision, ...run ? { runNumber: String(run.number), runId: run.id } : {} } }
}

/**
 * The text of a default-branch CI transition: what failed (or recovered) at which commit, one line per failing
 * workflow, and how to read the failed jobs and their logs. A recovery names the previously failing jobs instead.
 */
export function ciSummary(repository: string, branch: string, sha: string, failing: CiFailure[], previous: string[]): string {
  const at = sha.slice(0, 7)
  const lines = failing.length
    ? [`Default-branch CI on ${branch} failed at ${at} (${new Set(failing.flatMap(item => item.jobs.map(job => job.name))).size} failing jobs).`,
      ...failing.map(item => `- ${item.workflow} run #${item.runNumber}: ${item.jobs.map(job => job.name).join(', ')} failed`)]
    : [`Default-branch CI on ${branch} recovered at ${at}${previous.length ? ` (previously failing: ${previous.join(', ')})` : ''}.`]
  for (const item of failing) {
    const job = item.jobs[0]
    if (job) lines.push(`${item.workflow} logs: gitcode/runs/${item.runId}; full log: gc actions job log ${item.runId} ${job.id} -R ${repository}`)
  }
  return lines.join('\n')
}
