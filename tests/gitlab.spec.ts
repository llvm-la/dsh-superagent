import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine, key, type Assessor, type Executor, type OutboundMessage, type Trigger } from '../src/core/index.ts'
import { apply as applyGitlab, gitlabKind, issueTrigger, noteTrigger, pollFailure, pollRound, sendNote }
  from '../src/sources/gitlab.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Store } from '../src/app/store.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { cursorAt } from '../src/sources/poll.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'

// Timestamps relative to two days ago stay inside the poll horizon and let streams start before their items.
const at = (hour: number): string => new Date(Math.floor(Date.now() / 86_400_000 - 2) * 86_400_000 + hour * 3_600_000).toISOString()
const ISSUE = { iid: 7, title: 'LoongArch codegen bug', description: 'wrong addressing on @dsh-agent',
  state: 'opened', created_at: at(1), updated_at: at(1),
  web_url: 'https://gitlab.internal/g/p/-/issues/7', author: { username: 'alice' } }
const NOTE = { id: 3, body: 'please also check LA464', author: { username: 'alice' }, system: false,
  created_at: at(2), updated_at: at(2) }
const TRIGGER_ID = key('gitlab-issue', '7', at(1))
const CONFIG = { cli: 'glab', url: 'https://gitlab.internal', project: 'g/p', pollSeconds: 60, failuresBeforeError: 3,
  observeIssues: true, observeMrs: true, observeComments: true, observeCi: false }

function host(overrides: Partial<SourceContextDeps> = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'gitlab-')), 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({
    eval: { mode: 'auto' },
    sources: { gitlab: { enabled: true, config: CONFIG } },
    policy: { sources: { gitlab: { allowed: [{ id: 'alice' }] } } },
  }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(gitlabKind)
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor, outbox })
  const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const deps: SourceContextDeps = { store, engine, outbox: { send: () => {} }, commands, sources,
    deployment: testDeployment(), ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  // The issue stream starts before its item, as a switch-on does.
  store.set('gitlab-issue-stream', { since: at(0), started: at(0) })
  return { ...deps, store, engine, commands, receive, health: board.all, ctx: sourceContextOf(deps, gitlabKind) }
}

/** Mocks `glab api` by path; an unknown path answers 404 through `CliError`. */
function glab(h: ReturnType<typeof host>, answer: (path: string, method: string) => unknown) {
  vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
  return vi.spyOn(h.commands, 'run').mockImplementation(async (_program: string, args: string[]) => {
    if (args[0] !== 'api') throw new Error(`unexpected non-api call: ${args.join(' ')}`)
    const path = args[1] ?? ''
    const method = path === '--method' ? (args[2] ?? '') : 'GET'
    const target = method === 'POST' ? (args.at(-1) ?? '') : path
    const value = answer(target, method)
    if (value === undefined) throw new CliError(`404 ${target} not found`, 404, 1)
    return JSON.stringify(value)
  })
}

function api(h: ReturnType<typeof host>, answers: { issues?: unknown[]; mrs?: unknown[]; notes?: unknown[]; mr?: unknown }) {
  return glab(h, path => {
    if (path === 'user') return { username: 'dsh-agent' }
    if (path === 'todos?per_page=50') return []
    if (path.startsWith('projects/g%2Fp/issues?state=opened')) return answers.issues ?? []
    if (path.startsWith('projects/g%2Fp/merge_requests?state=opened')) return answers.mrs ?? []
    if (path.startsWith('projects/g%2Fp/issues/7/notes')) return answers.notes ?? []
    if (path === 'projects/g%2Fp/merge_requests/9') return answers.mr
    return undefined
  })
}

describe('gitlab source', () => {
  it('translates an issue once, marks a mention addressed, and never the agent itself', () => {
    const first = issueTrigger(ISSUE, 'dsh-agent', 'g/p')
    expect(first.id).toBe(issueTrigger({ ...ISSUE }, 'dsh-agent', 'g/p').id)
    expect(first.addressed).toBe('mention')
    expect(first.threads).toEqual([{ source: 'gitlab', id: '7' }])
    expect(first.channel?.address).toMatchObject({ number: '7', kind: 'issue', project: 'g/p' })
    expect(noteTrigger({ ...NOTE, author: { username: 'dsh-agent' } }, { number: 7, isMr: false }, 'dsh-agent', 'g/p'))
      .toBeUndefined()
    expect(applyGitlab).toBeTypeOf('function')
  })

  it('lets the agent account request work by starting its own issue or note with its mention', () => {
    const issue = issueTrigger({ ...ISSUE, author: { username: 'dsh-agent' }, description: '@dsh-agent 把设置页的按钮文案改短' }, 'dsh-agent', 'g/p')
    expect(issue.human).toBe(true)
    expect(issue.addressed).toBe('mention')
    const note = noteTrigger({ ...NOTE, author: { username: 'dsh-agent' }, body: '@dsh-agent 请按上面的要求处理' }, { number: 7, isMr: false }, 'dsh-agent', 'g/p')
    expect(note).toMatchObject({ human: true, addressed: 'mention' })
    // A mention that is not at the start stays an automated message: the agent cannot trigger itself mid-report.
    expect(issueTrigger({ ...ISSUE, author: { username: 'dsh-agent' }, description: '进度更新,已提交 @dsh-agent 检查' }, 'dsh-agent', 'g/p').human).toBe(false)
    expect(noteTrigger({ ...NOTE, author: { username: 'dsh-agent' }, body: '完成,见 @dsh-agent 的总结' }, { number: 7, isMr: false }, 'dsh-agent', 'g/p')).toBeUndefined()
  })

  it('takes in the new Issue once, evaluates an allowed mention as explicit, and deduplicates the replay', async () => {
    const h = host()
    api(h, { issues: [ISSUE] })
    expect(await pollRound(h.ctx)).toBe(60)
    expect(await h.receive.mock.results[0]!.value).toBe('stored')
    expect(h.engine.candidate(TRIGGER_ID)?.strength).toBe('explicit')
    expect(h.store.get('gitlab-issue-stream')).toEqual({ since: cursorAt(at(1)), started: at(0) })
    await pollRound(h.ctx)
    expect(await h.receive.mock.results[1]!.value).toBe('duplicate')
    expect(h.receive).toHaveBeenCalledTimes(2)
    h.store.close()
  })

  it('accepts an allowed mention and reads the subscribed thread notes once per note', async () => {
    const h = host()
    api(h, { issues: [ISSUE], notes: [NOTE] })
    await pollRound(h.ctx)
    h.engine.decide(TRIGGER_ID, { kind: 'accept', title: 'Fix the codegen', scope: 'LoongArch backend', reason: 'asked' })
    expect(h.store.tickets.list()).toHaveLength(1)
    expect(h.receive).toHaveBeenCalledTimes(1)
    await pollRound(h.ctx)
    expect(h.receive).toHaveBeenCalledTimes(3)
    expect(await h.receive.mock.results[1]!.value).toBe('duplicate')
    expect(await h.receive.mock.results[2]!.value).toBe('stored')
    expect(h.store.triggers.get(key('gitlab-note', 'issue', '7', '3', at(2)))?.text).toBe('please also check LA464')
    h.store.close()
  })

  it('closes a followed merge request as merged', async () => {
    const h = host()
    api(h, { issues: [ISSUE], notes: [], mr: { ...ISSUE, iid: 9, title: 'The MR', state: 'merged',
      merged_at: at(4), source_branch: 'fix', web_url: 'https://gitlab.internal/g/p/-/merge_requests/9' } })
    await pollRound(h.ctx)
    h.engine.decide(TRIGGER_ID, { kind: 'accept', title: 'Fix the codegen', scope: 'LoongArch backend', reason: 'asked' })
    const ticket = h.store.tickets.list()[0]!
    h.store.threads.save({ key: 'gitlab:9', ref: { source: 'gitlab', id: '9' }, createdAt: at(0),
      correlated: [], pending: [], subscriptions: [], meta: { kind: 'mr' } })
    h.engine.bindThread(ticket.id, { source: 'gitlab', id: '9' }, true)
    const closed = vi.fn()
    vi.spyOn(h.engine, 'threadClosed').mockImplementation(closed)
    await pollRound(h.ctx)
    expect(closed.mock.calls.at(-1)).toEqual([{ source: 'gitlab', id: '9' }, 'merged', at(4)])
    h.store.close()
  })

  it('sends a note once per message id, answers gone on 404, and throws otherwise', async () => {
    const h = host()
    const message: OutboundMessage = { id: 'm1', channel: { source: 'gitlab', thread: 'gitlab:7',
      address: { number: '7', kind: 'issue', project: 'g/p' } }, text: 'hello', kind: 'reply' }
    let posts = 0
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program: string, args: string[]) => {
      if (args[2] === 'POST') { posts += 1; return '{}' }
      return JSON.stringify(posts ? [{ body: 'hello\n\n<!-- dsh-superagent:m1 -->' }] : [])
    })
    await expect(sendNote({ commands: h.commands }, message)).resolves.toBe('sent')
    await expect(sendNote({ commands: h.commands }, message)).resolves.toBe('sent')
    expect(posts).toBe(1)
    vi.spyOn(h.commands, 'run').mockImplementation(async () => { throw new CliError('404 not found', 404, 1) })
    await expect(sendNote({ commands: h.commands }, message)).resolves.toBe('gone')
    vi.spyOn(h.commands, 'run').mockImplementation(async () => { throw new CliError('boom', 500, 1) })
    await expect(sendNote({ commands: h.commands }, message)).rejects.toThrow('boom')
    h.store.close()
  })

  it('knows what it listens to and finds threads by number and URL', () => {
    const config = gitlabKind.schema.parse(CONFIG)
    expect(gitlabKind.scope?.({ meta: { kind: 'comment', number: 7 } }, config))
      .toEqual({ listened: true, observed: true, row: 'comments' })
    expect(gitlabKind.scope?.({ meta: { kind: 'issue' } }, { ...config, observeIssues: false }))
      .toEqual({ listened: true, observed: false, row: 'issues' })
    expect(gitlabKind.find?.('#7')).toEqual({ threads: ['gitlab:7'], terms: [] })
    expect(gitlabKind.find?.('https://gitlab.internal/g/p/-/merge_requests/9'))
      .toEqual({ threads: ['gitlab:9'], terms: [] })
    expect(pollFailure(3, 3, new Error('x'))?.state).toBe('error')
    expect(pollFailure(1, 3, new Error('x'))).toBeUndefined()
  })

  it('registers the kind, and registration returns a disposer', () => {
    const registry = new SourceRegistry(() => SettingsSchema.parse({}), new HealthBoard())
    const dispose = registry.register(gitlabKind)
    expect(registry.kind('gitlab')?.kind).toBe('gitlab')
    dispose()
    expect(registry.kind('gitlab')).toBeUndefined()
  })
})
