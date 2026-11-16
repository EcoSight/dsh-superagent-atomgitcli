/** Read-side GitCode conversation pages and review-discussion reads for assessments. */
import { z } from 'zod'
import type { Trigger } from '../core/index.ts'
import { validItems, type Commands } from '../infra/commands.ts'
import type { ContextMessage, ContextPartName, ThreadContext } from './kind.ts'
import type { GitcodeConfig } from './gitcode.ts'
import { GitcodeCommentSchema, GitcodeIssueSchema, GitcodeJobSchema, GitcodePullSchema, lineOf, type GitcodeComment } from './gitcode-trigger.ts'

/** The agent-safe flag tail every gc invocation carries. */
const FLAGS = ['--no-interactive', '--no-update-check']
const api = async <T>(commands: Commands, path: string, schema: z.ZodType<T>): Promise<T> => {
  const account = commands.deployment.gitcode
  if (!account) throw new Error('The GitCode Source has no resolved account')
  return schema.parse(JSON.parse(await commands.run(account.cli, ['api', `repos/${account.repository}/${path}`, ...FLAGS])))
}

/** Reads one page of an issue or pull conversation: the description first on page 1, then up to 100 comments, oldest first. */
export async function conversationPage(commands: Commands, kind: 'issue' | 'pull', number: string, page: number): Promise<{ messages: ContextMessage[]; next: string | null }> {
  const messages: ContextMessage[] = []
  const path = `${kind === 'issue' ? 'issues' : 'pulls'}/${number}`
  if (page === 1) {
    const detail = kind === 'issue'
      ? await api(commands, path, GitcodeIssueSchema)
      : await api(commands, path, GitcodePullSchema)
    messages.push({ id: detail.html_url, from: detail.user.login, at: detail.created_at ?? '', text: `${detail.title}\n\n${detail.body ?? ''}`, url: detail.html_url })
  }
  const listed = await api(commands, `${path}/comments?direction=desc&per_page=100&page=${page}`, z.array(z.unknown()))
  const comments = validItems(GitcodeCommentSchema, listed).reverse()
  // A discussion groups its replies; each after the first names the first as the message it answers.
  const firstOf = new Map<string, string>()
  for (const item of comments) if (item.discussion_id && !firstOf.has(item.discussion_id)) firstOf.set(item.discussion_id, String(item.id))
  messages.push(...comments.map(comment => {
    const root = comment.discussion_id ? firstOf.get(comment.discussion_id) : undefined
    return { id: String(comment.id), from: comment.user.login, at: comment.created_at ?? '', text: comment.body ?? '',
      ...root && root !== String(comment.id) ? { reply_to: root } : {},
      ...comment.diff_file ? { path: comment.diff_file, ...(lineOf(comment.diff_position) != null ? { line: lineOf(comment.diff_position)! } : {}) } : {} }
  }))
  return { messages, next: listed.length === 100 ? String(page + 1) : null }
}

/** Reads every comment of a pull discussion, oldest first. */
async function discussionMessages(commands: Commands, number: string, discussionId: string): Promise<ContextMessage[]> {
  const items: GitcodeComment[] = []
  for (let page = 1; ; page++) {
    const listed = await api(commands, `pulls/${number}/comments?direction=desc&per_page=100&page=${page}`, z.array(z.unknown()))
    items.push(...validItems(GitcodeCommentSchema, listed))
    if (listed.length < 100) break
  }
  return items.filter(item => item.discussion_id === discussionId).reverse().map(comment =>
    ({ id: String(comment.id), from: comment.user.login, at: comment.created_at ?? '', text: comment.body ?? '',
      ...comment.diff_file ? { path: comment.diff_file, ...(lineOf(comment.diff_position) != null ? { line: lineOf(comment.diff_position)! } : {}) } : {} }))
}

/**
 * Context reader for a GitCode Trigger: the review discussion of an inline comment trigger, or the issue or pull
 * conversation by page, whose first page carries the description. The Trigger's own message is its comment id.
 */
export const gitcodeThreadContext: ThreadContext<GitcodeConfig> = {
  messageId: trigger => trigger.meta.commentId != null ? String(trigger.meta.commentId) : trigger.url ?? '',
  read: async (commands: Commands, trigger: Trigger, part: ContextPartName, cursor: string | undefined) => {
    // The default branch's CI has no conversation; its Trigger is its context.
    if (typeof trigger.meta.branch === 'string') {
      const message = { id: trigger.url ?? trigger.id, from: 'CI', at: trigger.at, text: trigger.text, bot: true as const }
      return { messages: [message], body: { status: 'branch_ci', messages: [message] }, status: 'branch_ci' }
    }
    const kind = trigger.meta.kind === 'pull' ? 'pull' : 'issue'
    const number = String(trigger.meta.number ?? '')
    if (kind === 'pull' && typeof trigger.meta.discussionId === 'string') {
      const messages = await discussionMessages(commands, number, trigger.meta.discussionId)
      const read = part === 'thread' ? messages : messages.slice(0, 1)
      return { messages: read, body: { status: 'review_thread', messages: read }, status: 'review_thread' }
    }
    const page = await conversationPage(commands, kind, number, Number(cursor ?? '1'))
    return { messages: page.messages, next: page.next ?? undefined, body: { messages: page.messages } }
  },
}

/** Reads the `gitcode/` resources workers and the main session address on demand: an Issue or PR, a page of its comments, or a review discussion. */
export async function readGitcode(commands: Commands, resource: string): Promise<unknown> {
  const pullDetail = /^gitcode\/pulls\/([1-9]\d*)\/?$/.exec(resource)
  if (pullDetail) {
    const detail = await api(commands, `pulls/${pullDetail[1]}`, GitcodePullSchema)
    return { number: detail.number, title: detail.title, state: detail.state, ...detail.merged_at ? { merged: true } : {},
      ...detail.draft ? { draft: true } : {}, ...detail.head && detail.base ? { head: detail.head.ref, base: detail.base.ref } : {},
      id: detail.html_url, from: detail.user.login, at: detail.created_at ?? '', text: detail.body ?? '', url: detail.html_url }
  }
  const issueDetail = /^gitcode\/issues\/([1-9]\d*)\/?$/.exec(resource)
  if (issueDetail) {
    const detail = await api(commands, `issues/${issueDetail[1]}`, GitcodeIssueSchema)
    return { number: detail.number, title: detail.title, state: detail.state, id: detail.html_url,
      from: detail.user.login, at: detail.created_at ?? '', text: `${detail.title}\n\n${detail.body ?? ''}`, url: detail.html_url }
  }
  if (/\/reviews(\/?|\/\d+)$/.test(resource)) throw new Error('GitCode has no review list: reviews are write-only and not read as a resource')
  if (/\/checks(\/?|\/\d+)$/.test(resource)) throw new Error('GitCode CI is read as pipeline runs: use gitcode/runs/<run-id>')
  const runJobs = /^gitcode\/runs\/([A-Za-z0-9-]+)\/?$/.exec(resource)
  if (runJobs) {
    const account = commands.deployment.gitcode
    if (!account) throw new Error('The GitCode Source has no resolved account')
    const jobs = z.array(GitcodeJobSchema).parse(JSON.parse(await commands.run(account.cli,
      ['actions', 'job', 'list', runJobs[1]!, '-R', account.repository, '--json', ...FLAGS])))
    return { jobs: jobs.map(job => ({ id: job.id, name: job.name, status: job.status,
      steps: (job.steps ?? []).map(step => ({ name: step.name ?? '', status: step.status ?? '' })) })) }
  }
  const match = /^gitcode\/(issues|pulls)\/([1-9]\d*)\/(comments|thread)(?:\/([1-9]\d*))?$/.exec(resource)
  if (!match) throw new Error(`Unknown GitCode resource: ${resource}; use gitcode/issues/<n>, gitcode/pulls/<n>, gitcode/runs/<run-id>, or append /comments/<page> or /thread/<comment-id>`)
  const [, kind, number, section, argument] = match
  if (kind === 'issues' && (section === 'thread' || argument && section === 'comments')) {
    // Issues have no review threads; their comments are the conversation pages readGitcode already serves.
    throw new Error('Review threads require a pull request')
  }
  if (section === 'thread') {
    if (!argument) throw new Error('Name the review thread by one of its comments: gitcode/pulls/<number>/thread/<comment-id>')
    // The resource names a comment; its discussion_id names the thread it belongs to.
    const items: GitcodeComment[] = []
    for (let page = 1; ; page++) {
      const body = await api(commands, `pulls/${number}/comments?direction=desc&per_page=100&page=${page}`, z.array(z.unknown()))
      items.push(...validItems(GitcodeCommentSchema, body))
      if (body.length < 100) break
    }
    const comment = items.find(item => String(item.id) === argument)
    if (!comment) throw new Error('No review comment of this PR has that id')
    const messages = await discussionMessages(commands, number!, comment.discussion_id ?? String(comment.id))
    if (!messages.length) throw new Error('No review comment of this PR has that discussion')
    return { messages }
  }
  // A comments page lists comments only, like GitHub's resource pages; the description leads the assessment context instead.
  const page = argument ? Number(argument) : 1
  const listed = await api(commands, `${kind}/${number}/comments?direction=desc&per_page=20&page=${page}`, z.array(z.unknown()))
  const comments = validItems(GitcodeCommentSchema, listed).reverse()
  const firstOf = new Map<string, string>()
  for (const comment of comments) if (comment.discussion_id && !firstOf.has(comment.discussion_id)) firstOf.set(comment.discussion_id, String(comment.id))
  const messages = comments.map(comment => {
    const root = comment.discussion_id ? firstOf.get(comment.discussion_id) : undefined
    return { id: String(comment.id), from: comment.user.login, at: comment.created_at ?? '', text: comment.body ?? '',
      ...root && root !== String(comment.id) ? { reply_to: root } : {},
      ...comment.diff_file ? { path: comment.diff_file, ...(lineOf(comment.diff_position) != null ? { line: lineOf(comment.diff_position)! } : {}) } : {} }
  })
  return { messages, ...listed.length === 20 ? { next_resource: `gitcode/${kind}/${number}/comments/${page + 1}` } : {} }
}
