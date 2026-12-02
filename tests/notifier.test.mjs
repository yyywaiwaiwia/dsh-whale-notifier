import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'

import {
  apply,
  buildPayload,
  buildStatusText,
  createJumpBridge,
  formatDuration,
  kindOf,
  normalizeConfig,
  pickTaskName,
  shortenTitle,
  shouldNotify,
  truncateText,
} from '../index.js'

function harness(config = {}, ctxExtra = {}, beforeApply = null) {
  const handlers = new Map()
  const spawned = []
  const warnings = []
  const ctx = {
    on(name, handler, options = {}) {
      const list = handlers.get(name) ?? []
      if (options.prepend) list.unshift(handler)
      else list.push(handler)
      handlers.set(name, list)
      return () => {
        const list = handlers.get(name)
        const index = list?.indexOf(handler) ?? -1
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(setup) {
      const dispose = setup()
      return () => dispose?.()
    },
    logger: () => ({ warn: message => warnings.push(message) }),
    ...ctxExtra,
  }
  beforeApply?.(ctx, handlers)
  apply(ctx, {
    ...config,
    spawn: (file, args, options) => {
      spawned.push({ file, args, options })
      return { on() {}, unref() {} }
    },
  })
  const emit = (name, ...args) => handlers.get(name)?.forEach(handler => handler(...args))
  const feed = (session, event) => emit('session/event', session, event)
  const start = (session, at) => feed(session, { type: 'turn/start', time: at })
  const end = (session, at, reason = { kind: 'completed' }) =>
    feed(session, { type: 'turn/end', time: at, data: { turn: 1, reason } })
  const subStart = info => emit('subagent/start', info)
  const subEnd = info => emit('subagent/end', info)
  const status = (agent, state) => emit('agent/status', { agent, status: state })
  const agentError = (agent, err) => emit('agent/error', { agent, error: err })
  const payloadOf = index => {
    const args = spawned[index].args
    const raw = args[args.indexOf('-Payload') + 1]
    return JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
  }
  return { ctx, handlers, spawned, warnings, feed, start, end, subStart, subEnd, status, agentError, payloadOf }
}

const ROOT = { id: 'root-0001', header: { cwd: 'C:\\Users\\me\\project-alpha' } }
const CHILD = {
  id: 'child-0002',
  header: { cwd: 'C:\\Users\\me\\project-alpha', origin: 'subagent' },
}

test('formatDuration renders seconds, minutes and hours', () => {
  assert.equal(formatDuration(0), '0 秒')
  assert.equal(formatDuration(999), '1 秒')
  assert.equal(formatDuration(12_000), '12 秒')
  assert.equal(formatDuration(60_000), '1 分')
  assert.equal(formatDuration(83_000), '1 分 23 秒')
  assert.equal(formatDuration(3_600_000), '1 小时')
  assert.equal(formatDuration(3_930_000), '1 小时 5 分')
  assert.equal(formatDuration(-5), '0 秒')
  assert.equal(formatDuration('bad'), '0 秒')
})

test('truncateText collapses whitespace and truncates with an ellipsis', () => {
  assert.equal(truncateText('  a \n b  ', 40), 'a b')
  assert.equal(truncateText('x'.repeat(20), 10), `${'x'.repeat(9)}…`)
  assert.equal(truncateText(undefined, 40), '')
})

test('normalizeConfig coerces values and keeps the new style fields', () => {
  const defaults = normalizeConfig()
  assert.equal(defaults.style, 'card')
  assert.equal(defaults.holdMs, 5200)
  assert.equal(defaults.appId, 'com.deepseek.dsh')
  assert.equal(defaults.maxTitleChars, 16)

  const coerced = normalizeConfig({
    enabled: 'false',
    style: 'TOAST',
    holdMs: '300',
    maxTitleChars: 999,
    maxStatusChars: 1,
    minNotifyIntervalMs: -1,
    sound: 'no',
  })
  assert.equal(coerced.enabled, false)
  assert.equal(coerced.style, 'toast')
  assert.equal(coerced.holdMs, 1200, 'hold time is floored')
  assert.equal(coerced.maxTitleChars, 60)
  assert.equal(coerced.maxStatusChars, 20)
  assert.equal(coerced.minNotifyIntervalMs, 0)
  assert.equal(coerced.sound, false)
  assert.equal(defaults.notifyOnQuestion, true)
  assert.equal(normalizeConfig({ notifyOnQuestion: 'off' }).notifyOnQuestion, false)
  assert.equal(defaults.notifySubagents, false, 'subagent completion is not a session finish by default')
  assert.equal(normalizeConfig({ notifySubagents: true }).notifySubagents, true, 'opt-in still works')
})

test('a user question raises an info card and keeps the waterfall chain', () => {
  const webServer = { register() { return () => {} } }
  const { handlers, spawned, payloadOf, warnings } = harness({}, { webServer })
  let nextCalls = 0
  const request = {
    questions: [{ id: 'q1', question: '要清到哪一档？', header: '清理范围' }],
    agent: { session: ROOT },
  }
  handlers.get('user-questions/request').forEach(handler => handler(request, () => { nextCalls++ }))
  assert.equal(nextCalls, 1, 'must call next() so the official UI answerer still sees the question')
  assert.equal(spawned.length, 1)
  const payload = payloadOf(0)
  assert.equal(payload.kind, 'info')
  assert.ok(payload.status.includes('清理范围'), 'header is shown')
  assert.ok(payload.status.includes('要清到哪一档？'), 'question text is shown')
  assert.equal(payload.sessionId, ROOT.id, 'card carries the asking session for click-to-jump')
  assert.equal(warnings.length, 0)
})

test('question observer is prepended ahead of the official answerer', () => {
  const webServer = { register() { return () => {} } }
  const answererCalls = []
  const { handlers, spawned, payloadOf } = harness({}, { webServer }, (ctx) => {
    ctx.on('user-questions/request', async (request, next) => {
      answererCalls.push(request)
      // Official answerers answer directly and never call next().
    })
  })
  const request = {
    questions: [{ id: 'q1', question: '要清到哪一档？', header: '清理范围' }],
    agent: { session: ROOT },
  }
  const nextCalls = []
  handlers.get('user-questions/request').forEach(handler =>
    handler(request, () => { nextCalls.push(handler) }))
  assert.equal(spawned.length, 1, 'the card is raised before the answerer terminates the waterfall')
  assert.equal(payloadOf(0).kind, 'info')
  assert.equal(answererCalls.length, 1, 'the official answerer still receives the question')
  assert.equal(nextCalls.length, 1, 'the observer passes the chain to the answerer')
})

test('a user question with no answerable session still calls next() without a card', () => {
  const { handlers, spawned } = harness()
  let nextCalls = 0
  handlers.get('user-questions/request').forEach(handler => handler({ questions: [] }, () => { nextCalls++ }))
  assert.equal(nextCalls, 1, 'agentless requests must not wedge the waterfall')
  assert.equal(spawned.length, 0)
})

test('notifyOnQuestion:false disables the question card', () => {
  const { handlers, spawned } = harness({ notifyOnQuestion: false })
  assert.equal(handlers.has('user-questions/request'), false)
  assert.equal(spawned.length, 0)
})

test('shouldNotify follows the reason and the switches', () => {
  const options = normalizeConfig({})
  assert.equal(shouldNotify('completed', options), true)
  assert.equal(shouldNotify('error', options), true)
  // Default flipped to true: a cut-off answer is a finished task the user is
  // waiting on, and silence made it look like the turn was still running.
  assert.equal(shouldNotify('max-tokens', options), true)
  assert.equal(shouldNotify('blocked', options), false)
  for (const kind of ['aborted', 'interrupted', 'forked']) {
    assert.equal(shouldNotify(kind, options), false, kind)
  }
  const strict = normalizeConfig({ notifyOnMaxTokens: false, notifyOnBlocked: true })
  assert.equal(shouldNotify('max-tokens', strict), false)
  assert.equal(shouldNotify('blocked', strict), true)
})

test('shortenTitle abbreviates at a boundary and leaves prose to scroll', () => {
  assert.equal(shortenTitle('短名字'), '短名字')
  assert.equal(shortenTitle('fix the build pipeline cache key'), 'fix the build…')
  assert.equal(
    shortenTitle('把任务完成通知插件改成大肥鱼贴纸'),
    '把任务完成通知插件改成大肥鱼贴纸',
    'a name without a boundary is kept whole so the card scrolls it',
  )
  assert.equal(shortenTitle('a'.repeat(40), 10), `${'a'.repeat(9)}…`, 'hard cut for latin identifiers')
})

test('pickTaskName prefers the session title and falls back to the folder', () => {
  const withTitle = {
    get: name => (name === 'sessionTitle' ? { get: () => ({ title: '  改弹窗  ' }) } : undefined),
  }
  assert.equal(pickTaskName(ROOT, withTitle), '改弹窗')
  assert.equal(pickTaskName(ROOT, { get: () => undefined }), 'project-alpha')
  assert.equal(pickTaskName({ id: 'x', header: {} }, undefined), '任务')
  const broken = { get: () => { throw new Error('nope') } }
  assert.equal(pickTaskName(ROOT, broken), 'project-alpha')
})

test('buildStatusText describes outcome, duration and subagent turns', () => {
  const options = normalizeConfig({})
  assert.equal(buildStatusText({ kind: 'completed' }, 42_000, options), '已完成 · 用时 42 秒')
  assert.equal(
    buildStatusText({ kind: 'error', error: { message: 'HTTP 401  invalid key' } }, 8000, options),
    '出错 · HTTP 401 invalid key · 用时 8 秒',
  )
  assert.equal(
    buildStatusText({ kind: 'completed' }, 9000, options, { child: true }),
    '子代理 · 已完成 · 用时 9 秒',
  )
  assert.match(buildStatusText({ kind: 'max-tokens' }, undefined, options), /输出到上限/)
  const long = buildStatusText({ kind: 'error', error: { message: 'x'.repeat(300) } }, 1000, options)
  assert.ok(long.length <= options.maxStatusChars)
})

test('kindOf maps turn reasons to the card mood', () => {
  assert.equal(kindOf({ kind: 'completed' }), 'success')
  assert.equal(kindOf({ kind: 'error', error: {} }), 'error')
  assert.equal(kindOf({ kind: 'max-tokens' }), 'info')
  assert.equal(kindOf(undefined), 'success')
})

test('apply sends a card payload for a finished turn', () => {
  const { spawned, start, end, payloadOf } = harness({
    minNotifyIntervalMs: 0,
    ctx: undefined,
  }, {
    get: name => (name === 'sessionTitle' ? { get: () => ({ title: '改弹窗' }) } : undefined),
  })
  const now = Date.now()
  start(ROOT, now - 12_000)
  end(ROOT, now)

  assert.equal(spawned.length, 1)
  const payload = payloadOf(0)
  assert.equal(payload.title, '改弹窗')
  assert.equal(payload.status, '已完成 · 用时 12 秒')
  assert.equal(payload.kind, 'success')
  assert.match(payload.sticker, /whale-happy\.png$/)
  assert.equal(payload.style, 'card')
  assert.equal(spawned[0].args[0], '-NoProfile')
  assert.equal(spawned[0].args[3], '-File')
  assert.match(spawned[0].args[4], /notify\.ps1$/)
})

test('apply uses the dizzy sticker for a failed turn', () => {
  const { start, end, payloadOf } = harness({ minNotifyIntervalMs: 0 })
  const now = Date.now()
  start(ROOT, now - 20_000)
  end(ROOT, now, { kind: 'error', error: { message: 'HTTP 401: invalid api key' } })
  const payload = payloadOf(0)
  assert.equal(payload.kind, 'error')
  assert.match(payload.sticker, /whale-dizzy\.png$/)
  assert.match(payload.status, /invalid api key/)
})

test('apply stays quiet for short, subagent, aborted and replayed turns', () => {
  const { spawned, start, end } = harness({ minNotifyIntervalMs: 0 })
  const now = Date.now()

  start(ROOT, now)
  end(ROOT, now + 100)
  assert.equal(spawned.length, 0, 'short turn')

  start(CHILD, now - 9000)
  end(CHILD, now)
  assert.equal(spawned.length, 0, 'subagent turn')

  start(ROOT, now - 9000)
  end(ROOT, now, { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(spawned.length, 0, 'aborted turn')

  const stale = now - 10 * 60_000
  start(ROOT, stale - 30_000)
  end(ROOT, stale)
  assert.equal(spawned.length, 0, 'replayed turn')
})

test('subagent/end stays silent by default (a child is not the session finish)', () => {
  const webServer = { register() { return () => {} } }
  const { spawned, subStart, subEnd } = harness(
    { minNotifyIntervalMs: 0, minDurationMs: 0 },
    { webServer },
  )
  subStart({ id: 'child-9', parentSessionId: 'root-0001', runId: 'run-1', local: true })
  subEnd({ id: 'child-9', parentSessionId: 'root-0001', runId: 'run-1', local: true, stopReason: 'completed' })

  assert.equal(spawned.length, 0, 'a subagent finishing is only part of the parent session')
})

test('subagent/end sends a card when the user opts in', () => {
  const webServer = { register() { return () => {} } }
  const { spawned, subStart, subEnd, payloadOf } = harness(
    { notifySubagents: true, minNotifyIntervalMs: 0, minDurationMs: 0 },
    { webServer },
  )
  subStart({ id: 'child-9', parentSessionId: 'root-0001', runId: 'run-1', local: true })
  subEnd({ id: 'child-9', parentSessionId: 'root-0001', runId: 'run-1', local: true, stopReason: 'completed' })

  assert.equal(spawned.length, 1)
  const payload = payloadOf(0)
  assert.equal(payload.sessionId, 'child-9')
  assert.equal(payload.kind, 'success')
  assert.match(payload.status, /子代理 · 已完成/)
  assert.equal(payload.title, '子代理任务')
})

test('subagent/end stays quiet when subagent notifications are disabled', () => {
  const { spawned, subStart, subEnd } = harness({ notifySubagents: false, minDurationMs: 0 })
  subStart({ id: 'child-10', parentSessionId: 'root-0001', runId: 'run-2', local: true })
  subEnd({ id: 'child-10', parentSessionId: 'root-0001', runId: 'run-2', local: true, stopReason: 'completed' })
  assert.equal(spawned.length, 0)
})

test('aborted subagent ends stay silent, errors still notify when opted in', () => {
  const quiet = harness({ minDurationMs: 0 })
  quiet.subEnd({ id: 'child-11', parentSessionId: 'root-0001', local: true, stopReason: 'aborted' })
  assert.equal(quiet.spawned.length, 0, 'aborted child')

  const failed = harness({ notifySubagents: true, minNotifyIntervalMs: 0 })
  failed.subEnd({ id: 'child-12', parentSessionId: 'root-0001', local: true, stopReason: 'error' })
  assert.equal(failed.spawned.length, 1, 'failed child notifies when opted in, even without a start time')
  assert.equal(failed.payloadOf(0).kind, 'error')
})

test('a subagent turn arriving through session/event does not double-notify', () => {
  const { spawned, subEnd, start, end } = harness(
    { notifySubagents: true, minNotifyIntervalMs: 0, minDurationMs: 0 },
  )
  start(CHILD, Date.now() - 9000)
  end(CHILD, Date.now())
  subEnd({ id: CHILD.id, parentSessionId: 'root-0001', local: true, stopReason: 'completed' })
  assert.equal(spawned.length, 1, 'only the lifecycle card, not the session/event one')
})

test('apply rate-limits one session and survives a broken spawner', () => {
  let calls = 0
  const handlers = new Map()
  const warnings = []
  apply(
    {
      on(name, handler) {
        handlers.set(name, handler)
      },
      effect() {},
      logger: () => ({ warn: message => warnings.push(message) }),
    },
    {
      minNotifyIntervalMs: 5000,
      spawn: () => {
        calls += 1
        if (calls === 1) throw new Error('spawn ENOENT')
        return { on() {}, unref() {} }
      },
    },
  )
  const feed = handlers.get('session/event')
  const now = Date.now()
  const turn = at => {
    feed(ROOT, { type: 'turn/start', time: at - 30_000 })
    feed(ROOT, { type: 'turn/end', time: at, data: { turn: 1, reason: { kind: 'completed' } } })
  }

  turn(now)
  assert.equal(calls, 1)
  assert.match(warnings.join('\n'), /spawn ENOENT/)

  turn(now + 1000)
  assert.equal(calls, 1, 'inside the rate limit')

  turn(now + 8000)
  assert.equal(calls, 2, 'allowed again after the gap, despite the earlier failure')
})

test('apply ignores unrelated events and a disabled plugin', () => {
  const { spawned, feed } = harness()
  feed(ROOT, { type: 'assistant/message', time: Date.now() })
  assert.equal(spawned.length, 0)

  const disabled = harness({ enabled: false })
  const now = Date.now()
  disabled.start(ROOT, now - 30_000)
  disabled.end(ROOT, now)
  assert.equal(disabled.spawned.length, 0)
})

test('apply reports a failure that died before the duration floor', () => {
  const { spawned, start, end, payloadOf } = harness({ minNotifyIntervalMs: 0 })
  const now = Date.now()
  start(ROOT, now - 1500)
  end(ROOT, now, { kind: 'error', error: { message: 'ECONNREFUSED' } })
  assert.equal(spawned.length, 1, 'a 1.5 s failure still notifies')
  assert.equal(payloadOf(0).kind, 'error')
})

test('apply keeps the start time of a turn that runs for hours', () => {
  const { spawned, start, end, payloadOf } = harness({ minNotifyIntervalMs: 0 })
  const now = Date.now()
  start(ROOT, now - 3 * 60 * 60_000)
  end(ROOT, now)
  assert.equal(spawned.length, 1)
  assert.match(payloadOf(0).status, /用时 3 小时/)
})

test('apply survives a flood of sessions without losing the current turn', () => {
  const { spawned, start, end, payloadOf } = harness({ minNotifyIntervalMs: 0 })
  const now = Date.now()
  for (let i = 0; i < 400; i += 1) {
    const session = { id: `bulk-${i}`, header: { cwd: 'C:\\work' } }
    start(session, now - 20_000)
    end(session, now)
  }
  start(ROOT, now - 20_000)
  end(ROOT, now)
  assert.equal(spawned.length, 401)
  assert.equal(payloadOf(400).title, 'project-alpha')
})
test('agent/status idle raises a fallback card when the turn/end record missed', () => {
  const { spawned, status, payloadOf } = harness({ minNotifyIntervalMs: 0, minDurationMs: 0 })
  const agent = { id: ROOT.id, session: ROOT }
  status(agent, 'running')
  status(agent, 'idle')
  assert.equal(spawned.length, 1)
  assert.equal(payloadOf(0).kind, 'success')
  assert.match(payloadOf(0).status, /已完成/)
})

test('agent/status idle without a running edge stays quiet', () => {
  const { spawned, status } = harness({})
  status({ id: ROOT.id, session: ROOT }, 'idle')
  assert.equal(spawned.length, 0)
})

test('status idle does not double-notify a turn already reported by turn/end', () => {
  const { spawned, start, end, status } = harness({ minNotifyIntervalMs: 0, minDurationMs: 0 })
  const now = Date.now()
  const agent = { id: ROOT.id, session: ROOT }
  start(ROOT, now - 12_000)
  end(ROOT, now)
  status(agent, 'running')
  status(agent, 'idle')
  assert.equal(spawned.length, 1)
})

test('agent/error raises a failure card even without a turn/end record', () => {
  const { spawned, agentError, payloadOf } = harness({ minNotifyIntervalMs: 0 })
  agentError({ id: ROOT.id, session: ROOT }, { message: 'ECONNREFUSED' })
  assert.equal(spawned.length, 1)
  assert.equal(payloadOf(0).kind, 'error')
  assert.match(payloadOf(0).status, /ECONNREFUSED/)
})

test('status and error edges for subagent sessions stay on the subagent path', () => {
  const { spawned, status, agentError } = harness({ minNotifyIntervalMs: 0, minDurationMs: 0 })
  const child = { id: CHILD.id, session: CHILD }
  status(child, 'running')
  status(child, 'idle')
  agentError(child, { message: 'boom' })
  assert.equal(spawned.length, 0)
})

test('the registry poll raises a card for a turn no event reported', async () => {
  const agent = { id: ROOT.id, session: ROOT, status: 'running' }
  const { spawned, payloadOf } = harness(
    { minNotifyIntervalMs: 0, minDurationMs: 0, pollIntervalMs: 60 },
    { agents: { list: () => [agent] } },
  )
  await new Promise(resolve => setTimeout(resolve, 140))
  agent.status = 'idle'
  await new Promise(resolve => setTimeout(resolve, 160))
  assert.equal(spawned.length, 1)
  assert.equal(payloadOf(0).kind, 'success')
  assert.match(payloadOf(0).status, /已完成/)
})

test('the registry poll ignores an agent that was already idle and subagent children', async () => {
  const child = { id: CHILD.id, session: CHILD, status: 'running' }
  const root = { id: ROOT.id, session: ROOT, status: 'idle' }
  const { spawned } = harness(
    { minNotifyIntervalMs: 0, minDurationMs: 0, pollIntervalMs: 60 },
    { agents: { list: () => [root, child] } },
  )
  await new Promise(resolve => setTimeout(resolve, 140))
  child.status = 'idle'
  await new Promise(resolve => setTimeout(resolve, 160))
  assert.equal(spawned.length, 0)
})

function fakeRes() {
  return {
    status: 0,
    text: '',
    headers: {},
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
    },
    end(chunk = '') {
      this.text = String(chunk)
    },
  }
}

function bridgeHarness() {
  const routes = []
  const ctx = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    effect(setup) {
      const dispose = setup()
      return () => dispose?.()
    },
  }
  const file = join(tmpdir(), `dsh-jump-test-${process.pid}-${Math.random().toString(36).slice(2)}.json`)
  const bridge = createJumpBridge(ctx, { warn() {} }, { file })
  const call = method => {
    const res = fakeRes()
    const route = routes.find(r => r.path === '/dsh-task-notifier/jump')
    route.handler({ method }, res)
    return res
  }
  const queue = (sessionId, at = Date.now()) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ sessionId, at }), 'utf8')
  }
  return { routes, bridge, call, queue, file }
}

test('a card click reaches the page exactly once', () => {
  const { routes, bridge, call, queue, file } = bridgeHarness()
  assert.equal(bridge.ok, true)
  // The jump, diagnostic heartbeat and trace routes are all registered.
  assert.equal(routes.length, 3)
  const jumpRoute = routes.find(r => r.path === '/dsh-task-notifier/jump')
  assert.ok(jumpRoute, 'the jump route is registered')
  assert.equal(jumpRoute.kind, 'exact')

  assert.deepEqual(JSON.parse(call('GET').text), {})

  queue('sess-42')
  const first = call('GET')
  assert.equal(first.status, 200)
  assert.deepEqual(JSON.parse(first.text), { sessionId: 'sess-42' })
  assert.equal(existsSync(file), false, 'the click file is consumed')

  assert.deepEqual(JSON.parse(call('GET').text), {}, 'no second jump')
})

test('a stale click is ignored and other methods are rejected', () => {
  const { call, queue } = bridgeHarness()
  queue('sess-old', Date.now() - 120_000)
  assert.deepEqual(JSON.parse(call('GET').text), {})
  assert.equal(call('POST').status, 405)
  assert.equal(call('GET').status, 200)
})

test('a broken click file answers with nothing instead of throwing', () => {
  const { call, file } = bridgeHarness()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '{not json', 'utf8')
  assert.deepEqual(JSON.parse(call('GET').text), {})
})

test('without a Web server the card stays a plain notice', () => {
  const bridge = createJumpBridge({ webServer: { register() { throw new Error('no server') } }, effect() {} }, { warn() {} })
  assert.equal(bridge.ok, false)
})

test('a finished turn carries the session id when the bridge is up', () => {
  const webServer = {
    register() {
      return () => {}
    },
  }
  const { payloadOf, start, end } = harness({ minNotifyIntervalMs: 0 }, { webServer })
  const now = Date.now()
  start(ROOT, now - 20_000)
  end(ROOT, now)
  assert.equal(payloadOf(0).sessionId, 'root-0001')
})

test('jumpOnClick can be turned off', () => {
  const routes = []
  const webServer = {
    register(route) {
      routes.push(route)
      return () => {}
    },
  }
  const { payloadOf, start, end } = harness({ minNotifyIntervalMs: 0, jumpOnClick: 'false' }, { webServer })
  const now = Date.now()
  start(ROOT, now - 20_000)
  end(ROOT, now)
  assert.equal(payloadOf(0).sessionId, undefined)
  // The diagnostics route is always registered; only the jump route is gated.
  assert.equal(routes.filter((r) => r.path === '/dsh-task-notifier/jump').length, 0)
  assert.equal(routes.filter((r) => r.path === '/dsh-task-notifier/diag').length, 1)
})
