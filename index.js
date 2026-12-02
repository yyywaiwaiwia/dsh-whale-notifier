import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

/**
 * Task-completion notifications for the DeepSeek Harness desktop app.
 *
 * A finished turn raises a sticker card (the blue whale "大肥鱼" decal) in the
 * lower-right corner: it pops in, shows the task name and how long it took,
 * then leaves. A plain Windows toast is used when the card cannot be drawn.
 */

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * Reload fingerprint. The unlag refresh swaps host modules without restarting
 * the process and without changing anything else the diag route returns, so the
 * version string is the only way to tell a fresh module from the booted one.
 */
const DIAG_VERSION = '1.1.24-no-subagent-card'

/**
 * Spawn self-test: retired. The seven-arm matrix (cmd echo arms, detached
 * production-shape arms, a sync notify.ps1 arm) answered its question —
 * "detached:true children never start in this Electron host" — and the fix
 * landed in 1.1.15. Every arm that touches notify.ps1 pops a real card on the
 * user's screen, so keeping the matrix live inside the diag route turned every
 * diagnostics GET into two surprise test cards.
 */
function runProbe() {
  return { state: 'retired' }
}

/**
 * Cordis refuses `ctx.webServer` to a plugin that did not put the service on
 * its inject list: reading it throws "cannot get property \"webServer\" without
 * inject" instead of yielding undefined. The click-to-jump route used to sit
 * inside a try/catch, so that throw arrived as "jump route not registered" and
 * the feature stayed quietly dead.
 *
 * An object inject entry is an *intercept config*, not an optionality flag —
 * `{ required: false }` would still be a hard dependency, only with an unused
 * config object attached. The plain array form says what actually happens: the
 * fiber waits for the HTTP carrier, which every Web host composition provides.
 * `createJumpBridge` still guards with a null check so a carrier without
 * `register` cannot break the rest of the plugin.
 */
export const inject = ['webServer', 'agents']

export const DEFAULTS = {
  /** Master switch; the Plugin Manager row can also disable the plugin. */
  enabled: true,
  /** `card` draws the sticker card, `toast` keeps the plain system notification. */
  style: 'card',
  /** How long the card stays before it leaves, in milliseconds. */
  holdMs: 5200,
  /** Skip notifications for turns shorter than this, in milliseconds. */
  minDurationMs: 5000,
  /** Never card a delegated subagent: it is only part of the parent's work,
   *  not the session finishing. Errors can still surface through agent/error.
   *  (惊鸿客 2026-11-27: 子任务完成不代表整个会话完成，不要单独弹卡。) */
  notifySubagents: false,
  /** Notify on `turn/end` with reason `error`. */
  notifyOnError: true,
  /** Notify when the model hit its output limit and the answer was cut off. */
  notifyOnMaxTokens: true,
  /** Notify when the turn was blocked before the model could answer. */
  notifyOnBlocked: false,
  /** Play a notification sound. */
  sound: true,
  /** AppUserModelID used by the plain-toast style and the fallback. */
  appId: 'com.deepseek.dsh',
  /** Longest task-name prefix kept when a name can be shortened cleanly. */
  maxTitleChars: 16,
  /** Longest status line, in characters. */
  maxStatusChars: 80,
  /** Ignore `turn/end` events older than this, in milliseconds (0 disables the check). */
  replayWindowMs: 60000,
  /** Minimum gap between two notifications of the same session, in milliseconds. */
  minNotifyIntervalMs: 1500,
  /** `powershell.exe` to run; empty means the bundled Windows PowerShell. */
  powershellPath: '',
  /** Pop a card when the agent asks the user a question (ask_user_question). */
  notifyOnQuestion: true,
  /** Clicking the card jumps to the session that finished. */
  jumpOnClick: true,
  /** Fallback registry poll interval in milliseconds; 0 disables the poll. */
  pollIntervalMs: 1000,
}

/** How long a click stays queued for the open page, in milliseconds. */
// A click survives this long in the queue. Chromium throttles a hidden page's
// timers to one poll per minute, so a click whose Focus-Harness lost the
// foreground race still has to be found by the NEXT throttled poll — 30s was
// shorter than that window and silently dropped the click.
const JUMP_TTL_MS = 120000

/** Path the page polls and the card posts to. */
const JUMP_PATH = '/dsh-task-notifier/jump'

/** Path that reports what the turn filter decided, so a stuck notifier can be read from outside. */
const DIAG_PATH = '/dsh-task-notifier/diag'
const HEARTBEAT_PATH = '/dsh-task-notifier/heartbeat'
const JTRACE_PATH = '/dsh-task-notifier/jtrace'

/**
 * Ring buffer of the last decisions this instance made. A notification that
 * never appears has three possible homes — the event never arrived, the filter
 * dropped it, or the card could not start — and without a log file to read the
 * plugin would be a black box. `/dsh-task-notifier/diag` publishes it.
 */
const DIAG = {
  applied: false,
  events: 0,
  turnsEnded: 0,
  sent: 0,
  statusEdges: 0,
  questionGets: 0,
  eventTypes: Object.create(null),
  decisions: [],
}
const diagNote = text => {
  DIAG.decisions.push(text)
  if (DIAG.decisions.length > 40) DIAG.decisions.shift()
}

/** Turn reasons that never raise a notification, whatever the options say. */
const SILENT_REASONS = new Set(['aborted', 'interrupted', 'forked'])

export function normalizeConfig(config = {}) {
  const raw = { ...DEFAULTS, ...(config ?? {}) }
  const number = (value, fallback, min = 0) => {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return fallback
    return Math.max(min, parsed)
  }
  const boolean = (value, fallback) => {
    if (typeof value === 'boolean') return value
    if (typeof value === 'string') {
      const text = value.trim().toLowerCase()
      if (text === 'true' || text === '1' || text === 'yes' || text === 'on') return true
      if (text === 'false' || text === '0' || text === 'no' || text === 'off') return false
    }
    if (typeof value === 'number') return value !== 0
    return fallback
  }
  const text = (value, fallback) => {
    if (typeof value !== 'string') return fallback
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : fallback
  }

  const style = text(raw.style, DEFAULTS.style).toLowerCase()

  return {
    enabled: boolean(raw.enabled, DEFAULTS.enabled),
    style: style === 'toast' ? 'toast' : 'card',
    holdMs: Math.max(1200, number(raw.holdMs, DEFAULTS.holdMs)),
    minDurationMs: number(raw.minDurationMs, DEFAULTS.minDurationMs),
    notifySubagents: boolean(raw.notifySubagents, DEFAULTS.notifySubagents),
    notifyOnError: boolean(raw.notifyOnError, DEFAULTS.notifyOnError),
    notifyOnMaxTokens: boolean(raw.notifyOnMaxTokens, DEFAULTS.notifyOnMaxTokens),
    notifyOnBlocked: boolean(raw.notifyOnBlocked, DEFAULTS.notifyOnBlocked),
    sound: boolean(raw.sound, DEFAULTS.sound),
    appId: text(raw.appId, DEFAULTS.appId),
    maxTitleChars: Math.min(60, Math.max(6, number(raw.maxTitleChars, DEFAULTS.maxTitleChars))),
    maxStatusChars: Math.min(200, Math.max(20, number(raw.maxStatusChars, DEFAULTS.maxStatusChars))),
    replayWindowMs: number(raw.replayWindowMs, DEFAULTS.replayWindowMs),
    minNotifyIntervalMs: number(raw.minNotifyIntervalMs, DEFAULTS.minNotifyIntervalMs),
    powershellPath: typeof raw.powershellPath === 'string' ? raw.powershellPath : '',
    notifyOnQuestion: boolean(raw.notifyOnQuestion, DEFAULTS.notifyOnQuestion),
    jumpOnClick: boolean(raw.jumpOnClick, DEFAULTS.jumpOnClick),
    pollIntervalMs: number(raw.pollIntervalMs, DEFAULTS.pollIntervalMs),
    /** Test seam: replace the process spawner. */
    spawn: typeof raw.spawn === 'function' ? raw.spawn : spawn,
  }
}

export function shouldNotify(kind, options) {
  if (SILENT_REASONS.has(kind)) return false
  switch (kind) {
    case 'error':
      return options.notifyOnError
    case 'max-tokens':
      return options.notifyOnMaxTokens
    case 'blocked':
      return options.notifyOnBlocked
    default:
      return true
  }
}

/**
 * Maps a subagent lifecycle `stopReason` onto the same turn-reason kinds the
 * card already understands. `refusal` (a policy/hook rejection of the child's
 * input) is reported as a blocked info card; anything unrecognized fails closed
 * as an error rather than silently dropping a finished background task.
 */
export function mapSubagentStopReason(stopReason) {
  switch (stopReason) {
    case 'completed':
      return 'completed'
    case 'error':
      return 'error'
    case 'max-tokens':
      return 'max-tokens'
    case 'refusal':
      return 'blocked'
    case 'aborted':
    case 'interrupted':
      return 'aborted'
    default:
      return 'error'
  }
}

export function formatDuration(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value)) return '0 秒'
  const totalSeconds = Math.max(0, Math.round(value / 1000))
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分`
}

export function truncateText(value, max) {
  const clean = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  const limit = Math.max(4, Math.floor(Number(max) || 0))
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`
}

/**
 * Picks the task name shown on the card: the session title, else the workspace
 * folder name.
 */
export function pickTaskName(session, ctx) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : undefined
    const snapshot = service?.get?.(session)
    const title = typeof snapshot?.title === 'string' ? snapshot.title.replace(/\s+/g, ' ').trim() : ''
    if (title.length > 0) return title
  } catch {
    // The title service is optional; fall through to the folder name.
  }
  const cwd = session?.header?.cwd
  if (typeof cwd === 'string' && cwd.trim().length > 0) {
    const name = basename(cwd)
    if (name.length > 0) return name
  }
  return '任务'
}

/**
 * Shortens a name to `maxChars` when it can be cut at a natural boundary; a
 * name without one is returned whole so the card can scroll it instead.
 */
export function shortenTitle(title, maxChars = DEFAULTS.maxTitleChars) {
  const text = String(title ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= maxChars) return text
  const head = text.slice(0, maxChars)
  const boundaries = [' ', '·', '，', ',', '、', '-', '—', '：', ':']
  let cut = -1
  for (const mark of boundaries) cut = Math.max(cut, head.lastIndexOf(mark))
  if (cut >= Math.max(4, Math.floor(maxChars / 2))) {
    return `${head.slice(0, cut).trim()}…`
  }
  // Chinese names lose their meaning when cut mid-phrase: keep them whole and
  // let the card scroll instead.
  if (/[\u3400-\u9fff]/.test(text)) return text
  return `${text.slice(0, maxChars - 1)}…`
}

export function buildStatusText(reason, duration, options, { child = false } = {}) {
  const parts = []
  if (child) parts.push('子代理')
  const kind = reason?.kind ?? 'completed'
  if (kind === 'error') {
    parts.push('出错')
    const message = reason?.error?.message
    if (typeof message === 'string' && message.trim().length > 0) parts.push(message)
  } else if (kind === 'max-tokens') {
    parts.push('输出到上限')
  } else if (kind === 'blocked') {
    parts.push('任务被拦截')
  } else {
    parts.push('已完成')
  }
  if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
    parts.push(`用时 ${formatDuration(duration)}`)
  }
  return truncateText(parts.join(' · '), options.maxStatusChars)
}

export function kindOf(reason) {
  const kind = reason?.kind ?? 'completed'
  if (kind === 'error') return 'error'
  if (kind === 'max-tokens' || kind === 'blocked') return 'info'
  return 'success'
}

export function buildPayload({ title, status, kind, options, sessionId }) {
  const sticker = join(
    PACKAGE_DIR,
    'assets',
    kind === 'error' ? 'whale-dizzy.png' : 'whale-happy.png',
  )
  const payload = {
    title,
    status,
    kind,
    sticker,
    holdMs: options.holdMs,
    style: options.style,
    appId: options.appId,
    sound: options.sound,
  }
  // Without an id the card stays a plain notice.
  if (typeof sessionId === 'string' && sessionId.length > 0) payload.sessionId = sessionId
  return payload
}

/** Where the card drops a click for the page to collect. */
export function jumpFilePath() {
  return join(tmpdir(), 'dsh-task-notifier', 'jump.json')
}

/**
 * Serves the session a card click queued. The card cannot call this itself:
 * the Web server sits behind an authenticated gate and only the page carries
 * the cookie, so the card writes a temp file and the page's poll reads it here.
 */
export function createJumpBridge(ctx, log, { file = jumpFilePath() } = {}) {
  const reply = (res, status, body, extra = {}) => {
    res.writeHead(status, {
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
      ...extra,
    })
    res.end(body)
  }

  const handler = (req, res) => {
    DIAG.jumpGets = (DIAG.jumpGets ?? 0) + 1
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      reply(res, 405, '{}', { allow: 'GET, HEAD' })
      return
    }
    let sessionId = ''
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const id = typeof parsed?.sessionId === 'string' ? parsed.sessionId.trim().slice(0, 128) : ''
      const at = Number(parsed?.at)
      const fresh = Number.isFinite(at) ? Date.now() - at < JUMP_TTL_MS : true
      if (id.length > 0 && fresh) sessionId = id
    } catch {
      // No click queued, or the file is half-written: answer with nothing.
      sessionId = ''
    }
    if (sessionId !== '') {
      try {
        rmSync(file, { force: true })
      } catch {
        // A stale file only risks a duplicate jump once.
      }
    }
    const body = sessionId === '' ? '{}' : JSON.stringify({ sessionId })
    reply(res, 200, req.method === 'HEAD' ? '' : body)
  }

  const server = ctx.webServer
  if (server === undefined || server === null || typeof server.register !== 'function') {
    log?.warn('jump route not registered: no web server service on this host')
    return { ok: false }
  }

  try {
    const dispose = server.register({ kind: 'exact', path: JUMP_PATH, handler })
    ctx.effect(() => dispose)
    // Diagnostic heartbeat endpoint: the client half POSTs here every poll
    // window while it is actually ticking. Landing in the diag counters lets
    // a screenshot decide whether the page is polling at all. Remove once
    // click-to-jump is verified end to end.
    const beat = (req, res) => {
      DIAG.beats = (DIAG.beats ?? 0) + 1
      DIAG.lastBeatAt = Date.now()
      reply(res, 200, '{}')
    }
    const disposeBeat = server.register({ kind: 'exact', path: HEARTBEAT_PATH, handler: beat })
    ctx.effect(() => disposeBeat)
    // Client-side trace sink: the page POSTs one short line per interesting
    // jump-poll event (visibility flips, ids received, openSession attempts).
    // The ring lands in diag so a stuck chain can be located without a console.
    if (!Array.isArray(DIAG.clientTrace)) DIAG.clientTrace = []
    const trace = (req, res) => {
      if (req.method !== 'POST') {
        reply(res, 405, '{}', { allow: 'POST' })
        return
      }
      let body = ''
      req.on('data', chunk => { body += String(chunk).slice(0, 512) })
      req.on('end', () => {
        let text = body
        try {
          text = String(JSON.parse(body)?.text ?? body)
        } catch {
          // raw text is fine
        }
        DIAG.clientTrace.push(`${new Date().toISOString()} ${text.slice(0, 200)}`)
        if (DIAG.clientTrace.length > 40) DIAG.clientTrace.shift()
        reply(res, 200, '{}')
      })
    }
    const disposeTrace = server.register({ kind: 'exact', path: JTRACE_PATH, handler: trace })
    ctx.effect(() => disposeTrace)
    return { ok: true }
  } catch (error) {
    log?.warn(`jump route not registered: ${error?.message ?? error}`)
    return { ok: false }
  }
}

export function apply(ctx, config) {
  const options = normalizeConfig(config)
  if (!options.enabled) return

  const log = createLog(ctx)
  if (process.platform !== 'win32') {
    log.warn('notifications are implemented for Windows only; the plugin stays idle')
    return
  }

  const turnStarts = new Map()
  const subagentStarts = new Map()
  const lastNotifiedAt = new Map()
  // Fallback edge: session/event turn/end can miss a background session whose
  // agent fiber was remounted, so the running→idle transition on the live bus
  // closes the gap. sessionId -> time the running edge was seen.
  const agentRuns = new Map()
  // The page polls a route that reads the click the card leaves behind.
  const jump = options.jumpOnClick ? createJumpBridge(ctx, log).ok : false

  const subagentKey = info => String(info?.id ?? info?.runId ?? '')

  const resolveSubagentName = info => {
    const agents = ctx.agents ?? (typeof ctx.get === 'function' ? ctx.get('agents') : undefined)
    try {
      const child = agents?.get?.(String(info.id))
      if (child?.session) return pickTaskName(child.session, ctx)
    } catch {
      // The registry may be gone; fall through to the parent title.
    }
    try {
      const parent = agents?.get?.(String(info.parentSessionId))
      if (parent?.session) {
        const parentTitle = pickTaskName(parent.session, ctx)
        if (parentTitle.length > 0) return `${parentTitle} · 子代理`
      }
    } catch {
      // Parent lookup is best effort; the generic label remains below.
    }
    return '子代理任务'
  }

  /** Shared send path: rate-limit, payload, spawn, diagnostics. */
  const raiseCard = ({ sessionId, title, status, kind, endedAt }) => {
    const previous = lastNotifiedAt.get(sessionId)
    if (previous !== undefined && endedAt - previous < options.minNotifyIntervalMs) return
    lastNotifiedAt.set(sessionId, endedAt)
    // A running turn may be hours old, so cap the map by size instead of by age.
    capSize(turnStarts, 256)
    pruneStale(lastNotifiedAt, endedAt, Math.max(options.minNotifyIntervalMs, 60000))
    const payload = buildPayload({
      title,
      status,
      kind,
      options,
      sessionId: jump ? sessionId : '',
    })
    diagNote(`send ${title}`)
    DIAG.sent += 1
    runNotification(payload, options, log)
  }

  // Read-only window into what this instance has seen and decided.
  try {
    const carrier = ctx.webServer
    if (carrier !== undefined && carrier !== null && typeof carrier.register === 'function') {
      const handler = (req, res) => {
        res.writeHead(200, {
          'cache-control': 'no-store',
          'content-type': 'application/json; charset=utf-8',
        })
        res.end(
          JSON.stringify({
            applied: DIAG.applied,
            version: DIAG_VERSION,
            events: DIAG.events,
            turnsEnded: DIAG.turnsEnded,
            sent: DIAG.sent,
            statusEdges: DIAG.statusEdges,
            questionGets: DIAG.questionGets ?? 0,
            eventTypes: DIAG.eventTypes,
            decisions: DIAG.decisions,
            probe: runProbe(),
            beats: DIAG.beats ?? 0,
            lastBeatAt: DIAG.lastBeatAt ?? 0,
            jumpGets: DIAG.jumpGets ?? 0,
            clientTrace: DIAG.clientTrace ?? [],
            jump,
          }),
        )
      }
      ctx.effect(() => carrier.register({ kind: 'exact', path: DIAG_PATH, handler }))
    }
  } catch {
    // Diagnostics are best effort; they must never stop the notifier.
  }

  DIAG.applied = true

  const handle = (session, event) => {
    const type = event?.type
    DIAG.events += 1
    DIAG.eventTypes[type] = (DIAG.eventTypes[type] ?? 0) + 1
    if (type === 'turn/start') {
      turnStarts.set(session.id, toTime(event.time))
      return
    }
    if (type !== 'turn/end') return
    DIAG.turnsEnded += 1

    const startedAt = turnStarts.get(session.id)
    turnStarts.delete(session.id)

    const endedAt = toTime(event.time)
    const reason0 = event.data?.reason ?? { kind: 'completed' }
    diagNote(`end ${session.id} ${reason0.kind} dur=${startedAt === undefined ? '?' : endedAt - startedAt} lag=${Date.now() - endedAt}`)
    if (options.replayWindowMs > 0 && Math.abs(Date.now() - endedAt) > options.replayWindowMs) {
      // A replayed or historical log, not a turn that just finished.
      diagNote('skip: replay window')
      return
    }

    const isChild = session.header?.origin === 'subagent'
    // Delegated children are reported through the `subagent/end` lifecycle
    // event; letting their own session/event turn/end through here would raise
    // a second card for the same background task.
    if (isChild) {
      diagNote('skip: subagent session/event')
      return
    }

    const reason = reason0
    if (!shouldNotify(reason.kind, options)) {
      diagNote(`skip: reason ${reason.kind}`)
      return
    }

    const duration = startedAt === undefined ? undefined : Math.max(0, endedAt - startedAt)
    // A failure is worth interrupting for even when the turn died in two seconds.
    const floor = reason.kind === 'error' ? 0 : options.minDurationMs
    if (duration !== undefined && duration < floor) {
      diagNote(`skip: too short ${duration} < ${floor}`)
      return
    }

    const kind = kindOf(reason)
    const title = shortenTitle(pickTaskName(session, ctx), options.maxTitleChars)
    const status = buildStatusText(reason, duration, options, { child: false })
    raiseCard({ sessionId: session.id, title, status, kind, endedAt })
  }

  const handleSubagentStart = info => {
    if (!info) return
    subagentStarts.set(subagentKey(info), Date.now())
  }

  const handleSubagentEnd = info => {
    if (!options.notifySubagents) {
      diagNote('skip: subagent disabled')
      return
    }
    if (!info || !info.id) return

    const reasonKind = mapSubagentStopReason(info.stopReason)
    if (SILENT_REASONS.has(reasonKind)) {
      diagNote(`skip: subagent ${info.stopReason}`)
      return
    }
    if (!shouldNotify(reasonKind, options)) {
      diagNote(`skip: reason ${reasonKind}`)
      return
    }

    const key = subagentKey(info)
    const startedAt = subagentStarts.get(key)
    subagentStarts.delete(key)
    const endedAt = Date.now()
    const duration = startedAt === undefined ? undefined : Math.max(0, endedAt - startedAt)
    const floor = reasonKind === 'error' ? 0 : options.minDurationMs
    if (duration !== undefined && duration < floor) {
      diagNote(`skip: too short ${duration} < ${floor}`)
      return
    }

    const reason = { kind: reasonKind }
    const kind = kindOf(reason)
    const title = shortenTitle(resolveSubagentName(info), options.maxTitleChars)
    const status = buildStatusText(reason, duration, options, { child: true })
    raiseCard({ sessionId: String(info.id), title, status, kind, endedAt })
  }

  const sessionIdOf = agent => agent?.session?.id ?? agent?.id
  const isChildAgent = agent => agent?.session?.header?.origin === 'subagent'

  // How long after a turn/end card a matching idle edge must stay silent, so
  // the two signals never stack two cards for the same finished task.
  const STATUS_DEDUP_MS = 30_000

  /**
   * Fallback completion edge. A background session's `turn/end` can miss the
   * host listener when its agent fiber is remounted mid-turn; the live bus still
   * reports the running→idle transition, so that edge raises the card instead.
   * Only an agent we saw go `running` counts: an idle edge on mount must not
   * produce a spurious card.
   */
  const handleAgentStatus = payload => {
    const agent = payload?.agent
    const session = agent?.session
    const sessionId = typeof sessionIdOf(agent) === 'string' ? sessionIdOf(agent) : ''
    if (sessionId === '' || isChildAgent(agent)) return

    const status = payload?.status
    DIAG.statusEdges += 1
    if (status === 'running') {
      agentRuns.set(sessionId, Date.now())
      diagNote(`status running ${sessionId}`)
      return
    }
    if (status !== 'idle') return

    const endedAt = Date.now()
    const previous = lastNotifiedAt.get(sessionId)
    if (previous !== undefined && endedAt - previous < STATUS_DEDUP_MS) {
      diagNote(`status idle ${sessionId} skip: recently notified`)
      return
    }
    const startedAt = agentRuns.get(sessionId) ?? turnStarts.get(sessionId)
    if (startedAt === undefined) {
      diagNote(`status idle ${sessionId} skip: no running edge`)
      return
    }
    agentRuns.delete(sessionId)
    const duration = Math.max(0, endedAt - startedAt)
    if (duration < options.minDurationMs) {
      diagNote(`status idle ${sessionId} skip: too short ${duration}`)
      return
    }
    const reason = { kind: 'completed' }
    const title = shortenTitle(pickTaskName(session ?? { id: sessionId, header: {} }, ctx), options.maxTitleChars)
    const statusText = buildStatusText(reason, duration, options, { child: false })
    raiseCard({ sessionId, title, status: statusText, kind: 'success', endedAt })
    diagNote(`status idle ${sessionId} fallback card dur=${duration}`)
  }

  /** Failures are also published on the live bus; cover sessions whose
   *  turn/end record never reaches the session/event stream. */
  const handleAgentError = payload => {
    const agent = payload?.agent
    const session = agent?.session
    const sessionId = typeof sessionIdOf(agent) === 'string' ? sessionIdOf(agent) : ''
    if (sessionId === '' || isChildAgent(agent)) return
    const endedAt = Date.now()
    const previous = lastNotifiedAt.get(sessionId)
    if (previous !== undefined && endedAt - previous < STATUS_DEDUP_MS) return
    const reason = { kind: 'error', error: payload?.error ?? {} }
    const title = shortenTitle(pickTaskName(session ?? { id: sessionId, header: {} }, ctx), options.maxTitleChars)
    const statusText = buildStatusText(reason, undefined, options, { child: false })
    raiseCard({ sessionId, title, status: statusText, kind: 'error', endedAt })
    diagNote(`agent/error ${sessionId}`)
  }

  // `global: true` is what makes this listener see every session. A session emits
  // with its carrier as the dispatch receiver, and Cordis drops any listener
  // whose ctx does not pass that carrier's scope filter
  // (`cordis/lib/index.js:834` — `hook.global || !filter || filter(hook.ctx)`).
  // Without the flag a root-level plugin subscribes successfully and is then
  // never called, which looks exactly like a notifier that stopped working.
  ctx.on(
    'session/event',
    (session, event) => {
      try {
        handle(session, event)
      } catch (error) {
        // A notifier must never break a turn.
        log.warn(`notification skipped: ${error?.message ?? error}`)
      }
    },
    { global: true },
  )

  // Delegated background tasks finish on the subagent lifecycle channel, not
  // the child's own session/event stream. `global: true` keeps these reaching a
  // root-level listener regardless of the tree-root scope carrier (same filter
  // rule as session/event above).
  const wrapLifecycle = handler => info => {
    try {
      handler(info)
    } catch (error) {
      log.warn(`subagent notification skipped: ${error?.message ?? error}`)
    }
  }
  ctx.on('subagent/start', wrapLifecycle(handleSubagentStart), { global: true })
  ctx.on('subagent/end', wrapLifecycle(handleSubagentEnd), { global: true })

  // Live-bus fallback edges for sessions whose session/event stream missed a
  // turn boundary (see handleAgentStatus / handleAgentError above).
  ctx.on('agent/status', wrapLifecycle(handleAgentStatus), { global: true })
  ctx.on('agent/error', wrapLifecycle(handleAgentError), { global: true })

  // Agent asks the human something (ask_user_question). This is a *waterfall*
  // event: the official UI answerer is another listener, so this observer MUST
  // call next() or it would swallow the question and leave the turn stuck with
  // no way to answer. `global: true` makes a root-level listener receive the
  // agent-scoped dispatch (cordis/lib/index.js:834 — hook.global bypasses the
  // scope filter). See @deepseek-ai/dsh-user-questions/src/index.ts:345-352,
  // src/types.ts:145-179 and the waterfall at cordis/lib/index.js:903-917.
  if (options.notifyOnQuestion) {
    // prepend keeps the observer ahead of the answering waterfall listener:
    // DSH's answerers answer directly without calling next(), so a trailing
    // observer would never run (cordis/lib/index.js:903-917).
    ctx.on(
      'user-questions/request',
      async (request, next) => {
        DIAG.questionGets = (DIAG.questionGets ?? 0) + 1
        try {
          const agent = request?.agent
          const sessionId = typeof agent?.session?.id === 'string' ? agent.session.id : ''
          if (sessionId !== '') {
            const first = Array.isArray(request?.questions) ? request.questions[0] : undefined
            const question = typeof first?.question === 'string' ? first.question : ''
            const header = typeof first?.header === 'string' ? first.header : ''
            const title = shortenTitle(pickTaskName(agent.session, ctx), options.maxTitleChars) || '需要你的确认'
            const status = question.length > 0
              ? truncateText(question.length > 0 && header.length > 0 ? `${header} · ${question}` : question, options.maxStatusChars)
              : 'Agent 正在等待你的回答'
            raiseCard({ sessionId, title, status, kind: 'info', endedAt: Date.now() })
            diagNote(`question ${sessionId}`)
          } else {
            diagNote('question skip: no sessionId')
          }
        } catch (error) {
          log.warn(`user-question notification skipped: ${error?.message ?? error}`)
        }
        // Never swallow the official answerer: keep the waterfall chain intact.
        return next()
      },
      { global: true, prepend: true },
    )
  }

  // Last-resort completion edge. Event delivery depends on each session's scope
  // carrier; reading the live agent registry does not, so a conversation whose
  // turn boundaries never reached the listeners above still raises exactly one
  // card when its agent goes idle. Polled, because there is no notification for
  // "this registry changed" that would survive the same filtering.
  const agentStates = new Map()
  const agentsOf = () => {
    try {
      const service = ctx.agents ?? (typeof ctx.get === 'function' ? ctx.get('agents') : undefined)
      const list = typeof service?.list === 'function' ? service.list() : []
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  const pollRegistry = () => {
    const live = new Set()
    for (const agent of agentsOf()) {
      const sessionId = sessionIdOf(agent)
      if (typeof sessionId !== 'string' || sessionId === '' || isChildAgent(agent)) continue
      live.add(sessionId)
      const state = agent.status === 'running' ? 'running' : 'idle'
      const previous = agentStates.get(sessionId)
      if (previous === undefined) {
        agentStates.set(sessionId, { state, at: Date.now() })
        continue
      }
      if (previous.state === state) continue
      const now = Date.now()
      if (state === 'running') {
        agentStates.set(sessionId, { state, at: now })
        continue
      }
      // A freshly mounted idle agent must not fire; only a turn that ran counts.
      const duration = previous.state === 'running' ? Math.max(0, now - previous.at) : -1
      agentStates.set(sessionId, { state, at: now })
      if (duration < 0) continue
      const last = lastNotifiedAt.get(sessionId)
      if (last !== undefined && now - last < STATUS_DEDUP_MS) {
        diagNote(`poll idle ${sessionId} skip: recently notified`)
        continue
      }
      if (duration < options.minDurationMs) {
        diagNote(`poll idle ${sessionId} skip: too short ${duration}`)
        continue
      }
      const reason = { kind: 'completed' }
      const title = shortenTitle(pickTaskName(agent.session ?? { id: sessionId, header: {} }, ctx), options.maxTitleChars)
      raiseCard({ sessionId, title, status: buildStatusText(reason, duration, options), kind: 'success', endedAt: now })
      diagNote(`poll idle ${sessionId} fallback card dur=${duration}`)
    }
    for (const id of agentStates.keys()) if (!live.has(id)) agentStates.delete(id)
  }

  let pollTimer = 0
  if (options.pollIntervalMs > 0) {
    try {
      pollTimer = setInterval(() => {
        try {
          pollRegistry()
        } catch (error) {
          log.warn(`registry poll skipped: ${error?.message ?? error}`)
        }
      }, Math.max(50, options.pollIntervalMs))
      if (typeof pollTimer?.unref === 'function') pollTimer.unref()
    } catch {
      // A host without timers still has the event paths above.
    }
  }

  ctx.on('agent/disposed', payload => {
    const id = payload?.agent?.id
    if (id === undefined) return
    turnStarts.delete(id)
    lastNotifiedAt.delete(id)
    subagentStarts.delete(String(id))
    agentRuns.delete(String(id))
    agentStates.delete(String(id))
  })

  ctx.effect(() => () => {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = 0
    turnStarts.clear()
    subagentStarts.clear()
    lastNotifiedAt.clear()
    agentRuns.clear()
    agentStates.clear()
  })
}

function toTime(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Date.now()
}

/**
 * Drops entries of sessions that went quiet long ago, so a long-running app that
 * opened hundreds of sessions does not keep them all in memory.
 */
function pruneStale(map, now, maxAgeMs) {
  const horizon = now - Math.max(1000, maxAgeMs)
  for (const [key, value] of map) {
    if (!(value >= horizon)) map.delete(key)
  }
}

/** Keeps a map bounded, dropping the entries that started longest ago. */
function capSize(map, limit) {
  if (map.size <= limit) return
  const byAge = [...map.entries()].sort((a, b) => a[1] - b[1])
  for (const [key] of byAge.slice(0, map.size - limit)) map.delete(key)
}

function createLog(ctx) {
  const fallback = message => {
    try {
      process.stderr.write(`[task-notifier] ${message}\n`)
    } catch {
      // stderr may be closed in a packaged app; logging is best effort.
    }
  }
  try {
    const logger = typeof ctx.logger === 'function' ? ctx.logger('task-notifier') : undefined
    if (logger && typeof logger.warn === 'function') {
      return { warn: message => logger.warn(message) }
    }
  } catch {
    // fall through to stderr
  }
  return { warn: fallback }
}

function resolvePowershell(configured) {
  if (configured && existsSync(configured)) return configured
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const bundled = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(bundled) ? bundled : 'powershell.exe'
}

export function notificationScriptPath() {
  return join(PACKAGE_DIR, 'assets', 'notify.ps1')
}

function runNotification(payload, options, log) {
  const script = notificationScriptPath()
  const scriptExists = existsSync(script)
  if (!scriptExists) {
    log.warn(`missing ${script}`)
    return
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
  const executable = resolvePowershell(options.powershellPath)

  let child
  try {
    // NB: no `detached: true` here. In the Electron host process (the desktop
    // shell runs this plugin inside "DeepSeek Harness.exe --expose-internals"),
    // a detached + stdio:'ignore' child never actually starts: spawn returns a
    // pid, the exit event fires with a fabricated code 0 within ~65ms, and the
    // process leaves no trace in WMI. Verified by the probe matrix (arms B/F/G
    // pass with correct exit codes and real card lifecycles; arm E — the exact
    // detached production shape — always evaporates). A plain child plus
    // unref() keeps the host responsive and the card outlives nothing it needs
    // to: notify.ps1 closes itself after the hold.
    child = options.spawn(
      executable,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Payload', encoded],
      { windowsHide: true, stdio: 'ignore' },
    )
  } catch (error) {
    log.warn(`could not start ${executable}: ${error?.message ?? error}`)
    return
  }
  if (child && typeof child.on === 'function') {
    child.on('error', error => log.warn(`notifier failed: ${error?.message ?? error}`))
  }
  if (child && typeof child.unref === 'function') child.unref()
}