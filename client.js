window.__ModuleLoader__.load({
  id: 'dsh-whale-notifier',
  factory() {
    // The card is drawn by a separate PowerShell process, so it cannot reach
    // the page directly. It drops the finished session id into a temp file, the
    // host half serves it on a route, and this half polls that route.
    const route = '/dsh-task-notifier/jump'
    const pollMs = 900

    const trace = text => {
      try {
        fetch('/dsh-task-notifier/jtrace', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: String(text).slice(0, 200) }),
          cache: 'no-store',
          signal: AbortSignal.timeout(1500),
        }).catch(() => {})
      } catch {
        // tracing must never break polling
      }
    }

    return {
      inject: ['uiWorkspace'],
      apply(ctx) {
        try {
          const workspace = ctx.uiWorkspace ?? (typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined)
          let timer = 0
          let stopped = false

          const jump = sessionId => {
            trace(`jump got ${sessionId}`)
            try {
              if (workspace && typeof workspace.openSession === 'function') {
                workspace.openSession(sessionId)
                trace(`jump openSession ${sessionId}`)
                return
              }
              trace('jump no openSession')
            } catch (error) {
              trace(`jump openSession err ${String(error?.message ?? error).slice(0, 80)}`)
            }
            try {
              window.location.hash = `#/session/${encodeURIComponent(sessionId)}`
              trace(`jump hash ${sessionId}`)
            } catch {
              // Nothing else to try; the next notification shows it again.
            }
          }

          const tick = async () => {
            // Diagnostic heartbeat: write one line when polling actually runs,
            // throttled so a healthy page writes roughly once per second only
            // while a probe window is open. Remove once jump is verified.
            try {
              const now = Date.now()
              if (now - (window.__cslTickAt ?? 0) > 900) {
                window.__cslTickAt = now
                await fetch('/dsh-task-notifier/heartbeat', { cache: 'no-store', method: 'POST', signal: AbortSignal.timeout(2000) }).catch(() => {})
              }
            } catch { /* diagnostics must never break polling */ }
            // The visibility gate below was the original behavior: a hidden
            // page stopped polling entirely, so a click that brought the app
            // forward still waited for the next throttle window (up to a
            // minute) before consuming the queued jump. Chromium throttles
            // background timers anyway; the poll is one cheap fetch, so keep
            // polling even while hidden and let the timeout cap the cost.
            try {
              // A hung poll would stack up once per interval: the next tick fires
              // before the previous request settles. Cap it below the interval.
              const response = await fetch(route, { cache: 'no-store', signal: AbortSignal.timeout(pollMs - 100) })
              if (!response.ok) return
              const data = await response.json()
              const id = typeof data?.sessionId === 'string' ? data.sessionId : ''
              if (id.length > 0) jump(id)
            } catch {
              // The route is optional; a failed poll is silent.
            }
          }

          const start = () => {
            stopped = false
            timer = setInterval(tick, pollMs)
            try {
              // The card's click handler focuses this window; the moment the
              // page becomes visible, consume any queued jump immediately
              // instead of waiting for the (possibly throttled) next tick.
              document.addEventListener('visibilitychange', () => {
                trace(`visibility ${document.visibilityState}`)
                if (document.visibilityState === 'visible') tick()
              })
              window.addEventListener('focus', () => {
                trace('window focus')
                tick()
              })
            } catch { /* listeners are best effort */ }
          }
          const stop = () => {
            stopped = true
            if (timer) clearInterval(timer)
            timer = 0
          }

          if (typeof ctx.effect === 'function') {
            ctx.effect(() => {
              start()
              return stop
            })
          } else {
            start()
          }
        } catch (error) {
          // A notifier must never get in the way of the workspace.
          console.warn('[task-notifier] click-to-open is idle', error)
        }
      },
    }
  },
})
