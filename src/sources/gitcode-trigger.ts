/** GitCode v5 payload schemas, thread naming, and (from Task 4) Trigger translation. Validated against captured fixtures. */
import { z } from 'zod'

export const SOURCE = 'gitcode'
/** v5 returns an issue's number as a string, a PR's (and a comment target's) as a number; both are per-repository. */
const numberish = z.union([z.string(), z.number()]).transform(value => String(value))
export const GitcodeUserSchema = z.looseObject({ login: z.string(), id: z.union([z.string(), z.number()]).nullish(), name: z.string().nullish() })
export type GitcodeUser = z.infer<typeof GitcodeUserSchema>
/**
 * A comment of an issue or a PR. The repo-wide issue-comment stream routes each item to its thread through
 * `target.issue.number` (per-issue and per-PR comment reads carry the same `target`); PR comments carry
 * `discussion_id` (the reply-group key), and inline comments may add `diff_file`/`diff_position`.
 */
export const GitcodeCommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: GitcodeUserSchema,
  created_at: z.string().nullish(), updated_at: z.string().nullish(),
  discussion_id: z.string().nullish(), comment_type: z.string().nullish(),
  diff_file: z.string().nullish(), diff_position: z.number().nullish(), resolved: z.boolean().nullish(),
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
  head: z.looseObject({ ref: z.string().nullish(), sha: z.string().nullish() }).nullish(),
  base: z.looseObject({ ref: z.string().nullish() }).nullish(),
})
export type GitcodePull = z.infer<typeof GitcodePullSchema>
/** A repository object; the canonical `full_name` resolves case differences (login and path lookups are case-insensitive). */
export const GitcodeRepoSchema = z.looseObject({
  full_name: z.string(), default_branch: z.string().nullish(), ssh_url_to_repo: z.string().nullish(),
})
export type GitcodeRepo = z.infer<typeof GitcodeRepoSchema>
/** Thread ids: `issue:<number>` / `pull:<number>`; the full Thread keys are `gitcode:issue:<n>` / `gitcode:pull:<n>`. */
export const threadId = (kind: 'issue' | 'pull', number: string | number): string => `${kind}:${number}`
