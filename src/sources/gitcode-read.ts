/** Read-side GitCode conversation pages and review-discussion reads for assessments. */
import { z } from 'zod'
import type { Trigger } from '../core/index.ts'
import { validItems, type Commands } from '../infra/commands.ts'
import type { ContextMessage, ContextPartName, ThreadContext } from './kind.ts'
import type { GitcodeConfig } from './gitcode.ts'
import { GitcodeCommentSchema, GitcodeIssueSchema, GitcodePullSchema, type GitcodeComment } from './gitcode-trigger.ts'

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
      ...comment.diff_file ? { path: comment.diff_file, ...(comment.diff_position != null ? { line: comment.diff_position } : {}) } : {} }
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
      ...comment.diff_file ? { path: comment.diff_file, ...(comment.diff_position != null ? { line: comment.diff_position } : {}) } : {} }))
}

/**
 * Context reader for a GitCode Trigger: the review discussion of an inline comment trigger, or the issue or pull
 * conversation by page, whose first page carries the description. The Trigger's own message is its comment id.
 */
export const gitcodeThreadContext: ThreadContext<GitcodeConfig> = {
  messageId: trigger => trigger.meta.commentId != null ? String(trigger.meta.commentId) : trigger.url ?? '',
  read: async (commands: Commands, trigger: Trigger, part: ContextPartName, cursor: string | undefined) => {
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
