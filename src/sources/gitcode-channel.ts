/** GitCode outbound channel: posts issue and PR comments and discussion replies under the agent account. */
import { z } from 'zod'
import type { ChannelRef, OutboundMessage } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import type { Commands } from '../infra/commands.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { gitcodePage } from './gitcode-trigger.ts'

const ListedComment = z.looseObject({ body: z.string().nullish() })
/** True when the thread is gone: GitCode reports a missing thread as HTTP 404; other failures stay retryable. */
const gone = (error: unknown): boolean => error instanceof CliError && (error.code === 404 || error.code === 410)
/**
 * Sends a reply to an issue or PR conversation. A PR discussion address also posts a top-level PR comment, not
 * `gc pr reply`: v5's `pulls/<n>/discussions/<id>/comments` is POST-only and its replies appear in no GET, so a reply
 * posted there could neither be deduplicated on retry nor received by polling (same fallback sendGithub uses when a
 * review thread's root is gone). The body carries an HTML marker of the message id; a retry first lists the thread's
 * comments and reports `sent` without posting again when its marker is already there, so Outbox retries never
 * duplicate a reply.
 */
export async function sendGitcode(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { commands } = host
  const account = commands.deployment.gitcode
  if (!account) throw new Error('The GitCode Source has no resolved account')
  const { kind, number } = message.channel.address as Record<string, string | undefined>
  if (!number || (kind !== 'issue' && kind !== 'pull')) throw new Error('Missing GitCode reply target')
  const flags = ['--no-interactive', '--no-update-check']
  try {
    const marker = `<!-- dsh-superagent:${message.id} -->`
    const listed = z.array(ListedComment).parse(JSON.parse(await commands.run(account.cli,
      [kind === 'pull' ? 'pr' : 'issue', 'comments', number, '-R', account.repository, '--json', ...flags])))
    if (listed.some(comment => (comment.body ?? '').includes(marker))) return 'sent'
    const body = `${message.text}\n\n${marker}`
    const post: string[] = kind === 'pull'
      ? ['pr', 'comment', number, '--body', body]
      : ['issue', 'comment', number, '--body', body]
    await commands.run(account.cli, [...post, '-R', account.repository, ...flags])
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}
export function gitcodeLink(address: Record<string, string>, links: ChannelLinks): ChannelLink {
  const number = address.number ?? ''
  const kind = address.kind === 'pull' ? 'pull' : 'issue'
  const repository = links.gitcode?.repository
  const review = kind === 'pull' && !!address.discussionId
  return { url: repository ? gitcodePage(repository, kind, number) : '',
    label: review
      ? { zh: `GitCode #${number} 的 review 讨论`, en: `Review discussion on GitCode #${number}` }
      : { zh: `GitCode #${number}`, en: `GitCode #${number}` } }
}
export type { ChannelRef }
