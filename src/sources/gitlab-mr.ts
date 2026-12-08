/** Merge request binding and claim rules for the GitLab Source: the analogue of `github-pull.ts`.
 * A ticket claims an MR when the MR is either the ticket's origin MR or one opened by the agent account
 * from a branch named after the ticket (last path segment = DSH_SUPERAGENT_NAME); one MR binds to at most
 * one open ticket. A bound ticket follows the MR thread, so notes and human approvals (see `pollApprovals`
 * in `gitlab.ts`) reach the worker, and a merged or closed MR ends the ticket. */
import { liveTicket, type Ticket } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { SOURCE, MrSchema, agentLogin, api, enc, type GitlabConfig, type GitlabMr } from './gitlab.ts'

export const readMr = async (ctx: SourceContext, iid: number, signal?: AbortSignal): Promise<GitlabMr> => {
  const config = ctx.config<GitlabConfig>(SOURCE)
  if (!config?.cli || !config.project) throw new Error('The GitLab Source is not configured')
  return MrSchema.parse(await api(ctx, config, `projects/${enc(config.project)}/merge_requests/${iid}`, signal))
}

/** Resolves the agent's GitLab username; call before `atomic` work, since `claimMr` itself is synchronous. */
export const mrAgentLogin = async (ctx: SourceContext, signal?: AbortSignal): Promise<string> => {
  const config = ctx.config<GitlabConfig>(SOURCE)
  if (!config?.cli || !config.project) throw new Error('The GitLab Source is not configured')
  return agentLogin(ctx, config, signal)
}

const mrNumber = (thread: string): number | undefined =>
  thread.startsWith(`${SOURCE}:`) ? Number(thread.slice(SOURCE.length + 1)) || undefined : undefined
/** The numbers of a ticket's open `gitlab:` threads. Issue and MR iids share one thread-key space; the numbers
 * only collide when one ticket follows an Issue and an MR of the same number, which claim rules make practically
 * unreachable — and a same-number collision with the ticket itself passes its own owner check harmlessly. */
export const mrsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => mrNumber(item.thread) ?? [])

/**
 * Validates and binds an open MR to a ticket when the MR is either the ticket's origin MR or an agent-authored
 * MR from a branch named after the ticket, enforcing that one MR binds to at most one open ticket. Synchronous
 * on purpose: run it inside the report's `atomic` block, with the agent login resolved beforehand by `mrAgentLogin`.
 * Returns an error message when binding is rejected, or undefined when the MR is bound or not open.
 */
export function claimMr(ctx: SourceContext, ticketId: string, iid: number, mr: GitlabMr, agent: string): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its MR was closed or work finished; do not resume it'
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const started = source?.source === SOURCE && source.meta.kind === 'mr' && source.meta.number === iid
  const opened = sameName(mr.author.username, agent) && !!ticket.execution?.name
    && mr.source_branch.split('/').at(-1) === ticket.execution.name
  if (!started && !opened) {
    return `MR does not belong to this ticket: use the source MR or an MR by ${agent} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit mr_iid when no MR exists`
  }
  const owner = ctx.tickets.open().find(item => mrsOf(item, true).includes(iid))
  if (owner && owner.id !== ticketId) return 'MR already belongs to another active ticket'
  const follow = ticket.follows?.find(item => item.thread === `${SOURCE}:${iid}`)
  if (mr.state === 'opened' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, iid, mr, opened)
  return undefined
}

function bind(ctx: SourceContext, ticketId: string, iid: number, mr: GitlabMr, own: boolean): void {
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: String(iid) }, own)
    // `kind: 'mr'` marks the thread so its notes read from the merge request (see pollThreadNotes).
    ctx.threads.describe(`gitlab:${iid}`, { label: mr.title, url: mr.web_url, facts: { branch: { value: mr.source_branch } } })
    ctx.threads.patch(`gitlab:${iid}`, { kind: 'mr', number: iid, url: mr.web_url, mrAuthor: mr.author.username })
  })
}
