/** GitLab Source: internal issues, merge requests, notes and todos as Triggers, replies as notes.
 * One project per instance, addressed through a `glab` CLI wrapper signed in to the agent's GitLab account
 * (the analogue of the GitHub Source's `gh` wrapper). Todos play notifications; per-stream cursors follow
 * `updated_after`; subscribed Threads read their notes; followed MRs close their Tickets on merge or close.
 * Approvals of followed open MRs are polled: a human approval becomes a Trigger on the MR thread (the review
 * verdict, as GitHub review events are), and a new push clears GitLab approvals, which re-arms the review round.
 * MR threads read the discussions API, so diff notes render their file:line (as GitHub inline review comments do)
 * and replies nest in the reviewer's discussion thread; 16.6's plain notes API carries neither discussion ids nor
 * positions. MR binding/claim rules live in `gitlab-mr.ts` (the analogue of `github-pull.ts`). Skeleton scope:
 * no pipeline CI yet (`observeCi` keeps its admission row but is not polled), and no cross-project MRs.
 * Split into trigger/channel/loop modules as it grows. */
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { key, type ChannelRef, type OutboundMessage, type ScopeResult, type Thread, type Trigger } from '../core/index.ts'
import { record, family } from '../kv.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'
import { CliError, validItems } from '../infra/commands.ts'
import { cursorAt, pause, pollThreads } from './poll.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

export const SOURCE = 'gitlab'
/** External kinds own their KV keys (see `src/kv.ts`): todo cursor, per-stream cursors, tracked MR states, and per-Thread note cursors. */
export const KV_GITLAB = {
  todos: record<number>('gitlab-todo-cursor'),
  issues: record<{ since: string; started: string }>('gitlab-issue-stream'),
  mrs: record<{ since: string; started: string }>('gitlab-mr-stream'),
  mrState: record<Record<string, string>>('gitlab-mr-state'),
  notes: family<number, [iid: string]>('gitlab-note-cursor:'),
  /** Last-seen approver usernames of one followed open MR; a new human name emits the approval Trigger. */
  approvals: family<string[], [iid: string]>('gitlab-approval-state:'),
}

const GitlabConfigSchema = z.object({
  cli: z.string().trim().default(''),
  url: z.string().trim().default(''),
  project: z.string().trim().default(''),
  pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false),
  observeMrs: z.boolean().default(false),
  observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false),
}).strict()
export type GitlabConfig = z.infer<typeof GitlabConfigSchema>

/** GitLab users are `username`; a deleted account shows as `ghost`. */
const UserSchema = z.looseObject({ username: z.string() }).nullable()
  .transform(user => user ?? { username: 'ghost' })
const IssueSchema = z.looseObject({
  iid: z.number(), title: z.string(), description: z.string().nullish(), state: z.string(),
  created_at: z.string(), updated_at: z.string().nullish(), web_url: z.string(), author: UserSchema,
})
export type GitlabIssue = z.infer<typeof IssueSchema>
export const MrSchema = IssueSchema.extend({
  source_branch: z.string().default(''), merged_at: z.string().nullish(), closed_at: z.string().nullish(),
})
export type GitlabMr = z.infer<typeof MrSchema>
/** GitLab's MR approvals endpoint: who approved. Per-approval times are absent, so Trigger IDs stamp detection time. */
export const ApprovalsSchema = z.looseObject({
  approved: z.boolean().nullish(),
  approved_by: z.array(z.looseObject({ user: UserSchema })).nullish(),
})
/** A note; `system` marks GitLab's own bookkeeping notes, which never authorize work and never become Triggers. */
const NoteSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), author: UserSchema, system: z.boolean().nullish(),
  created_at: z.string(), updated_at: z.string().nullish(),
})
/** Where a diff note sits: the reviewed file and line (the analogue of GitHub's `path`/`line`); no hunk text. */
const PositionSchema = z.looseObject({
  new_path: z.string().nullish(), old_path: z.string().nullish(),
  new_line: z.number().nullish(), old_line: z.number().nullish(),
})
/** A note as returned inside a discussion: the same note plus where it sits in the diff, resolvable state. */
const DiscussionNoteSchema = NoteSchema.extend({
  position: PositionSchema.nullish(), resolvable: z.boolean().nullish(), resolved: z.boolean().nullish(),
})
/** One discussion: a reply thread on an Issue or MR; its `id` is the target for threaded replies. */
const DiscussionSchema = z.looseObject({ id: z.string(), notes: z.array(DiscussionNoteSchema) })
/** A GitLab note enriched by the discussion it lives in (16.6's notes API lacks `discussion_id`). */
export type GitlabNote = z.infer<typeof DiscussionNoteSchema> & { discussionId?: string }
/** A todo, GitLab's analogue of a notification; `target` names the Issue or MR it is about. */
const TodoSchema = z.looseObject({
  id: z.number(), action_name: z.string().nullish(), target_type: z.string().nullish(),
  note_id: z.number().nullish(), created_at: z.string().nullish(),
  project: z.looseObject({ path_with_namespace: z.string().nullish() }).nullish(),
  target: z.looseObject({ iid: z.number() }).nullish(),
})
export type GitlabTodo = z.infer<typeof TodoSchema>
type Ref = { number: number; isMr: boolean }

/** The GitLab reply address: an Issue's or merge request's conversation, with the project it lives in;
 * `discussionId` targets a discussion thread so replies nest under the reviewed comment. */
export const gitlabChannel = (ref: Ref, project: string, url?: string, discussionId?: string): ChannelRef =>
  ({ source: SOURCE, thread: `gitlab:${ref.number}`,
    address: { number: String(ref.number), kind: ref.isMr ? 'mr' : 'issue', project,
      ...(url ? { url } : {}), ...(discussionId ? { discussionId } : {}) } })
/** GitLab mentions are `@username` word-bounded, case-insensitive. */
const mentions = (text: string, username: string): boolean =>
  new RegExp(`(?:^|[^a-zA-Z0-9_@])@${escapeRegExp(username)}(?![a-zA-Z0-9_-])`, 'i').test(text)
/**
 * A request the agent's own account writes to itself: the message starts by mentioning the agent
 * (the jwangkun fork's shared-account mode, ported for mirror issues opened by the agent account).
 * Only a message that starts with the mention counts, so the agent's own acknowledgements and
 * results (which never start with a mention) cannot turn into new requests.
 */
const selfRequest = (text: string | null | undefined, login: string): boolean =>
  new RegExp(`^\\s*@${escapeRegExp(login)}(?![a-zA-Z0-9_-])`, 'i').test(text ?? '')
const authorOf = (user: { username: string }, agent: string, selfRequested = false) =>
  ({ actor: { source: SOURCE, id: user.username }, human: !sameName(user.username, agent) || selfRequested })

/** The Trigger of a newly created Issue's title and body; the ID moves with `updated_at` so an edit ingests once. */
export function issueTrigger(issue: GitlabIssue, agent: string, project: string): Trigger {
  return { id: key('gitlab-issue', String(issue.iid), issue.updated_at ?? issue.created_at), source: SOURCE,
    threads: [{ source: SOURCE, id: String(issue.iid) }], ...authorOf(issue.author, agent, selfRequest(issue.description, agent)),
    at: issue.created_at, text: [issue.title, issue.description ?? ''].filter(Boolean).join('\n\n'),
    ...(mentions(`${issue.title}\n${issue.description ?? ''}`, agent) ? { addressed: 'mention' as const } : {}),
    channel: gitlabChannel({ number: issue.iid, isMr: false }, project, issue.web_url),
    ...(issue.web_url ? { url: issue.web_url } : {}),
    meta: { kind: 'issue', number: issue.iid, project } }
}

/** The Trigger of a newly opened merge request. */
export function mrTrigger(mr: GitlabMr, agent: string, project: string): Trigger {
  return { id: key('gitlab-mr', String(mr.iid), mr.updated_at ?? mr.created_at), source: SOURCE,
    threads: [{ source: SOURCE, id: String(mr.iid) }], ...authorOf(mr.author, agent, selfRequest(mr.description, agent)),
    at: mr.created_at, text: [mr.title, mr.description ?? ''].filter(Boolean).join('\n\n'),
    ...(mentions(`${mr.title}\n${mr.description ?? ''}`, agent) ? { addressed: 'mention' as const } : {}),
    channel: gitlabChannel({ number: mr.iid, isMr: true }, project, mr.web_url),
    ...(mr.web_url ? { url: mr.web_url } : {}),
    meta: { kind: 'mr', number: mr.iid, branch: mr.source_branch, project } }
}

/** The Trigger of one note; the agent's own notes produce none unless they start by mentioning the agent.
 * A diff note renders its file and line first (as a GitHub inline review comment does), and carries its
 * discussion id so replies nest in the reviewer's thread. */
export function noteTrigger(note: GitlabNote, ref: Ref, agent: string, project: string): Trigger | undefined {
  const self = selfRequest(note.body, agent)
  if (sameName(note.author.username, agent) && !self) return undefined
  const at = note.updated_at ?? note.created_at
  const place = note.position ? reviewPlace(note.position) : ''
  return { id: key('gitlab-note', ref.isMr ? 'mr' : 'issue', String(ref.number), String(note.id), at), source: SOURCE,
    threads: [{ source: SOURCE, id: String(ref.number) }], ...authorOf(note.author, agent, self), at,
    text: [place, note.body ?? ''].filter(Boolean).join('\n\n'),
    ...(mentions(note.body ?? '', agent) ? { addressed: 'mention' as const } : {}),
    channel: gitlabChannel(ref, project, undefined, note.discussionId),
    meta: { kind: 'comment', number: ref.number, noteId: note.id, ...(note.discussionId ? { discussionId: note.discussionId } : {}),
      mr: ref.isMr, project } }
}

/** Formats a diff note's file:line; `/dev/null` marks a deleted (old-only) path, so the old path wins there. */
export function reviewPlace(position: { new_path?: string | null; old_path?: string | null; new_line?: number | null; old_line?: number | null }): string {
  const path = position.new_path && position.new_path !== '/dev/null' ? position.new_path : position.old_path
  const line = position.new_line ?? position.old_line
  return path ? `${path}${line != null ? `:${line}` : ''}` : ''
}

export const enc = (project: string): string => project.includes('/') ? encodeURIComponent(project) : project
export const api = async (ctx: SourceContext, config: GitlabConfig, path: string, signal?: AbortSignal,
  method?: 'POST'): Promise<unknown> =>
  JSON.parse(await ctx.commands.withSignal(signal).run(config.cli,
    method ? ['api', '--method', method, path] : ['api', path]))

/** True when an error is a 404: the todo, target, or note no longer exists and can never come back. */
const gone = (error: unknown): boolean => error instanceof CliError && error.code === 404

/** Resolves the agent's GitLab username through its wrapper, once per round. */
export async function agentLogin(ctx: SourceContext, config: GitlabConfig, signal?: AbortSignal): Promise<string> {
  const user = await api(ctx, config, 'user', signal) as { username?: string }
  if (!user.username) throw new Error('glab api user returned no username')
  return user.username
}

/** What the Source receives: the stream switches decide what is observed; `row` names the admission row. */
function scopeOf(kind: string, meta: Record<string, unknown>, config: GitlabConfig): ScopeResult {
  const row = kind === 'ci' ? (typeof meta.branch === 'string' ? 'ci' : undefined)
    : kind === 'issue' ? 'issues' : kind === 'mr' ? 'mrs' : kind === 'comment' ? 'comments' : undefined
  const observed = row === 'issues' ? config.observeIssues : row === 'mrs' ? config.observeMrs
    : row === 'comments' ? config.observeComments : row === 'ci' ? config.observeCi : false
  return { listened: true, observed: row !== undefined && observed, ...(row ? { row } : {}) }
}

/** Notes of one thread past the cursor; MR threads read the discussions API (for discussion ids and diff
 * positions), Issue threads stay on the plain notes API. */
export async function readNotes(ctx: SourceContext, config: GitlabConfig, ref: Ref, agent: string, after: number,
  signal?: AbortSignal): Promise<{ count: number; last: number }> {
  if (ref.isMr) return readMrDiscussions(ctx, config, ref, agent, after, signal)
  const type = 'issues'
  let page = 1
  let count = 0
  let last = after
  for (;; page += 1) {
    const items = await api(ctx, config,
      `projects/${enc(config.project)}/${type}/${ref.number}/notes?sort=asc&per_page=100&page=${page}`, signal) as unknown[]
    const notes = validItems(NoteSchema, items).filter(note => note.id > after)
    if (!notes.length) break
    for (const note of notes) {
      if (signal?.aborted) throw new Error('The GitLab Source stopped during the read')
      const trigger = note.system ? undefined : noteTrigger(note, ref, agent, config.project)
      if (trigger && trigger.text) await ctx.receive(trigger)
      count += 1
      last = Math.max(last, note.id)
    }
    if (notes.length < 100) break
  }
  return { count, last }
}

/** Notes of one MR thread through the discussions API — 16.6's notes API carries no `discussion_id`, and only
 * discussions carry a diff note's `position`. Discussions come newest-first with no sort, so this sweeps every
 * page, then delivers the notes past the cursor oldest first; system notes advance the cursor silently, and
 * each Trigger carries its discussion id so replies land in the reviewer's thread. */
async function readMrDiscussions(ctx: SourceContext, config: GitlabConfig, ref: Ref, agent: string, after: number,
  signal?: AbortSignal): Promise<{ count: number; last: number }> {
  const fresh: GitlabNote[] = []
  let last = after
  for (let page = 1;; page += 1) {
    const items = await api(ctx, config,
      `projects/${enc(config.project)}/merge_requests/${ref.number}/discussions?per_page=100&page=${page}`, signal) as unknown[]
    const discussions = validItems(DiscussionSchema, items)
    if (!discussions.length) break
    for (const discussion of discussions) for (const note of discussion.notes) {
      if (note.id > last) last = note.id
      if (note.id > after) fresh.push({ ...note, discussionId: discussion.id })
    }
    if (discussions.length < 100) break
  }
  fresh.sort((a, b) => a.id - b.id)
  for (const note of fresh) {
    if (signal?.aborted) throw new Error('The GitLab Source stopped during the read')
    const trigger = note.system ? undefined : noteTrigger(note, ref, agent, config.project)
    if (trigger && trigger.text) await ctx.receive(trigger)
  }
  return { count: fresh.length, last }
}

/** One polling round: todos, then the observed streams, then the merge requests of open Tickets, then subscribed Threads,
 * then the known Threads that hold no Ticket. Each step fails independently so all steps run before the round fails. */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<number> {
  const config = ctx.config<GitlabConfig>(SOURCE)
  if (!config) return 60
  const failures: string[] = []
  const agent = await agentLogin(ctx, config, signal)
  const horizon = Date.parse(cursorAt(new Date().toISOString()))
  const fresh = (at: string | null | undefined, started: string): boolean =>
    Date.parse(at ?? '') >= Math.max(Date.parse(started), horizon)

  try { await pollTodos(ctx, config, agent, signal) } catch (error) { failures.push(`todos: ${String(error)}`) }
  try { await pollIssueStream(ctx, config, agent, fresh, signal) } catch (error) { failures.push(`issues: ${String(error)}`) }
  try { await pollMrStream(ctx, config, agent, fresh, signal) } catch (error) { failures.push(`merge_requests: ${String(error)}`) }
  try { await pollTicketMrs(ctx, config, agent, signal) } catch (error) { failures.push(`mr closes: ${String(error)}`) }
  try { await pollThreads(ctx, SOURCE, () => !ctx.config(SOURCE),
    thread => pollThreadNotes(ctx, config, agent, thread, signal)) }
  catch (error) { failures.push(`threads: ${String(error)}`) }
  if (signal?.aborted) return config.pollSeconds
  if (failures.length) throw new Error(`${failures.length} GitLab reads failed: ${failures.slice(0, 3).join('; ')}`)
  ctx.report(SOURCE, { state: 'ready', detail: `polled ${config.project}`, at: new Date().toISOString() })
  return config.pollSeconds
}

/** Reads GitLab todos newer than the cursor; a comment todo fetches its note, otherwise it fetches its target whole. */
/** Consumes todos the way GitHub Source consumes notifications: a todo only names a Thread — the
 * Thread's notes are then read behind the per-Thread cursor, because 16.6 leaves `note_id` empty on
 * note-mention todos. Done-marking matters: GitLab does not create a fresh todo for a target that
 * already holds a pending one, so consumed todos must be marked done to keep the channel open. */
async function pollTodos(ctx: SourceContext, config: GitlabConfig, agent: string, signal?: AbortSignal): Promise<void> {
  const items = validItems(TodoSchema,
    await api(ctx, config, 'todos?per_page=50', signal) as unknown[]).sort((a, b) => a.id - b.id)
  const after = ctx.state.get(KV_GITLAB.todos) ?? 0
  let last = after
  const consumed: number[] = []
  for (const todo of items.filter(item => item.id > after).slice(0, 50)) {
    if (signal?.aborted) throw new Error('The GitLab Source stopped during the read')
    last = todo.id
    const kind = todo.target_type === 'MergeRequest' ? 'mr' : todo.target_type === 'Issue' ? 'issue' : undefined
    const iid = todo.target?.iid
    const ours = sameName(todo.project?.path_with_namespace ?? '', config.project)
    if (!kind || iid == null || !ours) continue
    consumed.push(todo.id)
    const ref = { number: iid, isMr: kind === 'mr' }
    const type = kind === 'mr' ? 'merge_requests' : 'issues'
    if (todo.note_id != null) {
      const notes = validItems(NoteSchema,
        await api(ctx, config, `projects/${enc(config.project)}/${type}/${iid}/notes?per_page=100`, signal) as unknown[])
      const note = notes.find(item => item.id === todo.note_id)
      const trigger = note && noteTrigger(note, ref, agent, config.project)
      if (trigger) await ctx.receive(trigger)
    } else {
      const raw = await api(ctx, config, `projects/${enc(config.project)}/${type}/${iid}`, signal)
      // A Thread never seen before brings its body as the Trigger, as a new GitHub Issue does; later
      // todos on the same Thread only read its notes, so the body is never re-delivered. Whether the
      // body counts as a human request — including one the agent account writes to itself starting
      // with the mention — the trigger builders decide.
      const seen = ctx.state.get(KV_GITLAB.notes(String(iid))) !== undefined
      if (kind === 'mr') {
        const parsed = MrSchema.safeParse(raw)
        if (parsed.success) {
          if (!seen) await ctx.receive(mrTrigger(parsed.data, agent, config.project))
          ctx.threads.describe(`gitlab:${iid}`, { label: parsed.data.title, url: parsed.data.web_url,
            facts: { branch: { value: parsed.data.source_branch } } })
        }
      } else {
        const parsed = IssueSchema.safeParse(raw)
        if (parsed.success) {
          if (!seen) await ctx.receive(issueTrigger(parsed.data, agent, config.project))
          ctx.threads.describe(`gitlab:${iid}`, { label: parsed.data.title, url: parsed.data.web_url })
        }
      }
      const { count, last } = await readNotes(ctx, config, ref, agent, ctx.state.get(KV_GITLAB.notes(String(iid))) ?? 0, signal)
      if (count) ctx.state.set(KV_GITLAB.notes(String(iid)), last)
    }
  }
  if (last !== after) ctx.state.set(KV_GITLAB.todos, last)
  for (const id of consumed) {
    try { await api(ctx, config, `todos/${id}/mark_as_done`, signal, 'POST') }
    catch (error) { if (!gone(error)) throw error }
  }
}

/** New Issues since the stream's cursor; `started` marks when the stream was switched on. */
async function pollIssueStream(ctx: SourceContext, config: GitlabConfig, agent: string,
  fresh: (at: string | null | undefined, started: string) => boolean, signal?: AbortSignal): Promise<void> {
  if (!config.observeIssues) { ctx.state.set(KV_GITLAB.issues, undefined); return }
  const stored = ctx.state.get(KV_GITLAB.issues)
  const started = stored?.started ?? new Date().toISOString()
  const since = stored?.since ?? started
  const items = await api(ctx, config, `projects/${enc(config.project)}/issues?state=opened&order_by=updated_at&sort=asc`
    + `&updated_after=${encodeURIComponent(since)}&per_page=100`, signal) as unknown[]
  for (const issue of validItems(IssueSchema, items)) {
    if (signal?.aborted) throw new Error('The GitLab Source stopped during the poll')
    if (!selfRequest(issue.description, agent) && sameName(issue.author.username, agent)) continue
    if (!fresh(issue.created_at, started)) continue
    await ctx.receive(issueTrigger(issue, agent, config.project))
    ctx.threads.describe(`gitlab:${issue.iid}`, { label: issue.title, url: issue.web_url })
  }
  const newest = items.reduce<string>((acc, item) => { const at = (item as { updated_at?: string }).updated_at ?? ''
    return Date.parse(at) > Date.parse(acc) ? cursorAt(at) : acc }, since)
  ctx.state.set(KV_GITLAB.issues, { since: newest, started })
}

/** New merge requests since the stream's cursor. */
async function pollMrStream(ctx: SourceContext, config: GitlabConfig, agent: string,
  fresh: (at: string | null | undefined, started: string) => boolean, signal?: AbortSignal): Promise<void> {
  if (!config.observeMrs) { ctx.state.set(KV_GITLAB.mrs, undefined); return }
  const stored = ctx.state.get(KV_GITLAB.mrs)
  const started = stored?.started ?? new Date().toISOString()
  const since = stored?.since ?? started
  const items = await api(ctx, config, `projects/${enc(config.project)}/merge_requests?state=opened&order_by=updated_at`
    + `&sort=asc&updated_after=${encodeURIComponent(since)}&per_page=100`, signal) as unknown[]
  for (const mr of validItems(MrSchema, items)) {
    if (signal?.aborted) throw new Error('The GitLab Source stopped during the poll')
    if (!selfRequest(mr.description, agent) && sameName(mr.author.username, agent)) continue
    if (!fresh(mr.created_at, started)) continue
    await ctx.receive(mrTrigger(mr, agent, config.project))
    ctx.threads.describe(`gitlab:${mr.iid}`, { label: mr.title, url: mr.web_url,
      facts: { branch: { value: mr.source_branch } } })
  }
  const newest = items.reduce<string>((acc, item) => { const at = (item as { updated_at?: string }).updated_at ?? ''
    return Date.parse(at) > Date.parse(acc) ? cursorAt(at) : acc }, since)
  ctx.state.set(KV_GITLAB.mrs, { since: newest, started })
}

/** The Trigger of one human approval on an MR: the review verdict, routed to the ticket that follows the MR.
 * The agent's own approvals never produce one (pollApprovals filters them), so the agent cannot approve its
 * own work into a verdict; the ID stamps detection time, so a cleared-and-re-granted approval re-ingests. */
export function approvalTrigger(iid: number, approver: string, project: string, at: string): Trigger {
  return { id: key('gitlab-approval', String(iid), approver, at), source: SOURCE,
    threads: [{ source: SOURCE, id: String(iid) }], actor: { source: SOURCE, id: approver }, human: true, at,
    text: `人工评审通过:${approver} 在 MR !${iid} 上点了 approve。`,
    channel: gitlabChannel({ number: iid, isMr: true }, project),
    meta: { kind: 'approval', number: iid, mr: true, project, approver } }
}

/** Approvals of one followed open MR: a new human approver (never the agent account) emits the approval Trigger.
 * A new push clears GitLab approvals; the shrunken list updates state silently, which re-arms the review round. */
export async function pollApprovals(ctx: SourceContext, config: GitlabConfig, agent: string, iid: number,
  signal?: AbortSignal): Promise<void> {
  const key = String(iid)
  const stored = ctx.state.get(KV_GITLAB.approvals(key)) ?? []
  const parsed = ApprovalsSchema.parse(
    await api(ctx, config, `projects/${enc(config.project)}/merge_requests/${iid}/approvals`, signal))
  const by = (parsed.approved_by ?? []).map(item => item.user.username)
  if (by.length === stored.length && by.every(name => stored.includes(name))) return
  ctx.state.set(KV_GITLAB.approvals(key), by)
  for (const username of by.filter(name => !stored.includes(name))) {
    if (sameName(username, agent)) continue
    await ctx.receive(approvalTrigger(iid, username, config.project, new Date().toISOString()))
  }
}

/** Merge requests an open Ticket follows: a merged or closed one reports the close, which ends the Ticket when done. */
async function pollTicketMrs(ctx: SourceContext, config: GitlabConfig, agent: string, signal?: AbortSignal): Promise<void> {
  const tracked = ctx.state.get(KV_GITLAB.mrState) ?? {}
  const open = new Set<string>()
  for (const ticket of ctx.tickets.open()) {
    for (const follow of ticket.follows ?? []) {
      if (!follow.thread.startsWith(`${SOURCE}:`) || follow.closed) continue
      open.add(follow.thread.slice(SOURCE.length + 1))
    }
  }
  for (const iid of open) {
    if (signal?.aborted) throw new Error('The GitLab Source stopped during the poll')
    let mr: GitlabMr
    try {
      mr = MrSchema.parse(await api(ctx, config, `projects/${enc(config.project)}/merge_requests/${iid}`, signal))
    } catch (error) {
      // A 404 means a followed thread that is no longer an existing MR (deleted, or an Issue number followed
      // by mistake): the followed MR has ended, which closes the tickets that follow it.
      if (!gone(error)) throw error
      ctx.tickets.threadClosed({ source: SOURCE, id: iid }, 'closed', new Date().toISOString())
      delete tracked[iid]
      ctx.state.set(KV_GITLAB.approvals(iid), undefined)
      continue
    }
    tracked[iid] = mr.state
    if (mr.state !== 'opened' && mr.state !== 'locked') {
      ctx.tickets.threadClosed({ source: SOURCE, id: iid }, mr.state === 'merged' ? 'merged' : 'closed',
        mr.merged_at ?? mr.closed_at ?? new Date().toISOString())
      delete tracked[iid]
      ctx.state.set(KV_GITLAB.approvals(iid), undefined)
      continue
    }
    try { await pollApprovals(ctx, config, agent, Number(iid), signal) }
    catch (error) { if (!gone(error)) throw error }
  }
  for (const iid of Object.keys(tracked)) if (!open.has(iid)) delete tracked[iid]
  ctx.state.set(KV_GITLAB.mrState, tracked)
}

/** Notes of one subscribed Thread, oldest first behind its cursor; the Thread's meta carries its kind. */
async function pollThreadNotes(ctx: SourceContext, config: GitlabConfig, agent: string, thread: Thread,
  signal?: AbortSignal): Promise<void> {
  const iid = thread.key.slice(SOURCE.length + 1)
  const ref = { number: Number(iid), isMr: thread.meta?.['kind'] === 'mr' }
  const { count, last } = await readNotes(ctx, config, ref, agent, ctx.state.get(KV_GITLAB.notes(iid)) ?? 0, signal)
  if (count) ctx.state.set(KV_GITLAB.notes(iid), last)
}

/** Returns an error health once `failures` consecutive polls fail, or undefined so one interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}

async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves; until then nothing is polled.
  if (!ctx.configured()) { ctx.report(SOURCE, health('paused', 'setupPending')); return }
  while (!signal.aborted) {
    const config = ctx.config<GitlabConfig>(SOURCE)
    try {
      // An instance whose url, project or CLI is not configured yet stays paused, as an unset GitHub repository does.
      if (config && config.cli && config.url && config.project) await pollRound(ctx, signal)
      else ctx.report(SOURCE, health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report(SOURCE, failed)
    }
    await pause((config?.pollSeconds ?? 60) * 1000, signal)
  }
}

/** Hidden marker making an Outbox note retry idempotent, as the GitHub Channel's marker comment does. */
const noteMarker = (id: string): string => `<!-- dsh-superagent:${id} -->`

export async function sendNote(host: Pick<SourceContext, 'commands'> & { config?: Record<string, unknown> }, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { number, kind, project, discussionId } = message.channel.address
  if (!number || !project) throw new Error('Missing GitLab reply target')
  // The configured CLI (usually the wrapper signed in as the agent account); bare `glab` would act as
  // whatever account it finds and, without the wrapper's host pin, hit gitlab.com and answer 401.
  const cli = typeof host.config?.cli === 'string' && host.config.cli ? host.config.cli : 'glab'
  const type = kind === 'mr' ? 'merge_requests' : 'issues'
  const notes = `projects/${enc(project)}/${type}/${number}/notes`
  // A reply to a reviewed comment nests into its discussion thread; a plain note lands at the top level.
  const target = typeof discussionId === 'string' && discussionId
    ? `projects/${enc(project)}/${type}/${number}/discussions/${discussionId}/notes` : notes
  try {
    // A 404 on the marker read means the target is deleted or inaccessible, which can never receive the note again.
    const existing = JSON.parse(await host.commands.run(cli, ['api', `${notes}?per_page=100&sort=desc`])) as { body?: string }[]
    if (existing.some(note => note.body?.includes(noteMarker(message.id)))) return 'sent'
    // glab api takes raw string fields with `-f`; gh's `--data-urlencode` is not a glab flag.
    await host.commands.run(cli, ['api', '--method', 'POST', '-f',
      `body=${message.text}\n\n${noteMarker(message.id)}`, target])
    return 'sent'
  } catch (error) {
    // GitLab answers 404 for a deleted or inaccessible target, which can never receive the note again.
    if (error instanceof CliError && error.code === 404) return 'gone'
    throw error
  }
}

export const gitlabKind: SourceKind<GitlabConfig> = {
  kind: SOURCE,
  title: { zh: 'GitLab', en: 'GitLab' },
  description: { zh: '智能体的 GitLab 账号;接收项目里发给它的待办、Issue 与 MR 的讨论、状态变化。',
    en: 'The agent\'s GitLab account; receives the project\'s todos, Issue and merge request discussions, and state changes.' },
  schema: GitlabConfigSchema,
  fields: [
    { key: 'url', type: 'text', label: { zh: 'GitLab 地址', en: 'GitLab URL' },
      hint: { zh: 'GitLab 的基础地址,如 https://gitlab.internal.example。', en: 'The base URL, such as https://gitlab.internal.example.' } },
    { key: 'project', type: 'text', pattern: '[A-Za-z0-9_.\\-/]+', label: { zh: '监听的项目', en: 'Project' },
      hint: { zh: '写作 group/path。这个来源接收这个项目的待办与讨论。', en: 'Written group/path. This Source receives this project\'s todos and discussion.' } },
    { key: 'cli', type: 'text', label: { zh: '智能体的 glab CLI', en: 'Agent glab CLI' },
      hint: { zh: '命令名或绝对路径,通常是用 GLAB_CONFIG_DIR 登录智能体账号的包装脚本。保存时检查它登录的账号,然后重启 dsh-superagent。',
        en: 'A command name or absolute path, usually a wrapper signed in to the agent account through GLAB_CONFIG_DIR. Saving checks the account, then restarts dsh-superagent.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收项目里的新 Issue', en: 'Receive new Issues in the project' } },
    { key: 'observeMrs', type: 'switch', label: { zh: '接收项目里的新 MR', en: 'Receive new merge requests in the project' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收项目里的评论', en: 'Receive notes in the project' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收流水线状态', en: 'Receive pipeline state' },
      hint: { zh: '骨架版尚未轮询流水线;开关保留以决定准入行。', en: 'Not polled yet by this skeleton; the switch keeps the admission row available.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
  ],
  health: [SOURCE],
  scope: ({ meta }, config) => scopeOf(String(meta.kind ?? ''), meta, config),
  channel: {
    send: sendNote,
    link: (address, links) => {
      void links
      return { url: address.url ?? '', label: { zh: `GitLab #${address.number ?? ''}`, en: `GitLab #${address.number ?? ''}` } }
    },
  },
  threadContext: {
    messageId: trigger => String(trigger.meta.noteId ?? ''),
    read: async (commands, trigger, _part, cursor, config) => {
      // The notes of an Issue or MR are flat; every part reads the same conversation page.
      void _part
      const number = String(trigger.meta.number ?? '')
      const type = trigger.meta.kind === 'mr' ? 'merge_requests' : 'issues'
      const page = Number(cursor ?? '1') || 1
      const notes = validItems(NoteSchema, JSON.parse(await commands.run(config.cli, ['api',
        `projects/${enc(config.project)}/${type}/${number}/notes?sort=asc&per_page=50&page=${page}`])) as unknown[])
      const messages = notes.filter(note => !note.system).map(note => ({ id: String(note.id), from: note.author.username,
        at: note.created_at, text: note.body ?? '', .../\[bot\]$/.test(note.author.username) ? { bot: true as const } : {} }))
      return { messages, ...(notes.length >= 50 ? { next: String(page + 1) } : {}), body: { messages } }
    },
  },
  find: query => {
    const number = (/^#?(\d+)$/.exec(query.trim()) ?? /\/-\/(?:issues|merge_requests)\/(\d+)/.exec(query))?.[1]
    return { threads: number ? [`${SOURCE}:${number}`] : [], terms: [] }
  },
  policy: {
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().trim().min(1).max(100), name: z.string().trim().max(100).optional() }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().trim().min(1).max(100) }).strict()).optional(),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitLab 账号', en: 'GitLab accounts that may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9_.\\-]+' }] },
      { key: 'bots', type: 'rows', label: { zh: '可成为推断候选的机器人', en: 'Bots eligible for inferred candidates' },
        columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9_.\\-\\[\\]]+' }] },
    ],
    explicit: { zh: '名单里的人在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent in an Issue or a note.' },
    rows: stored => {
      const config = GitlabConfigSchema.parse(stored)
      return [
      { id: 'issues', label: 'Issues', note: config.observeIssues ? { zh: '全部新 Issue', en: 'All new Issues' } : { zh: '仅 @', en: '@ only' },
        cells: { listedUnaddressed: config.observeIssues, unlistedAddressed: true, unlistedUnaddressed: config.observeIssues } },
      { id: 'mrs', label: 'Merge requests', note: config.observeMrs ? { zh: '全部新 MR', en: 'All new MRs' } : { zh: '仅 @', en: '@ only' },
        cells: { listedUnaddressed: config.observeMrs, unlistedAddressed: true, unlistedUnaddressed: config.observeMrs } },
      { id: 'comments', label: { zh: '评论', en: 'Notes' }, note: config.observeComments ? { zh: '全部评论', en: 'All notes' } : { zh: '仅 @', en: '@ only' },
        cells: { listedUnaddressed: config.observeComments, unlistedAddressed: true, unlistedUnaddressed: config.observeComments } },
      { id: 'ci', label: 'Pipelines', note: config.observeCi ? { zh: '默认分支', en: 'Default branch' } : { zh: '关', en: 'off' },
        cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: config.observeCi } },
      ]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITLAB_URL', description: { zh: '这个来源监听的 GitLab 地址', en: 'The GitLab URL this Source watches' } },
      { key: 'DSH_SUPERAGENT_GITLAB_PROJECT', description: { zh: '监听的项目,group/path', en: 'The watched project, group/path' } },
      { key: 'DSH_SUPERAGENT_GITLAB_NUMBER', description: { zh: '工单来源的 Issue/MR 编号;不是从这个来源来的时为空',
        en: 'The Issue/MR number that started the ticket; empty when the ticket did not start on this Source' } },
      { key: 'DSH_SUPERAGENT_GITLAB_MR', description: { zh: '来源 MR 的引用,如 refs/merge-requests/12/head;非 MR 时为空',
        en: 'The source MR ref, such as refs/merge-requests/12/head; empty when the ticket did not start from an MR' } },
    ],
    values: ({ config, trigger }) => {
      const number = trigger?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      return { DSH_SUPERAGENT_GITLAB_URL: config.url, DSH_SUPERAGENT_GITLAB_PROJECT: config.project,
        DSH_SUPERAGENT_GITLAB_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITLAB_MR: number && trigger?.meta.kind === 'mr' ? `refs/merge-requests/${number}/head` : '' }
    },
  },
}

export const name = 'dsh-superagent-gitlab'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(gitlabKind), 'gitlab: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, gitlabKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report(SOURCE, { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
