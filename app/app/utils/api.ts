// Nuxt 4 auto-imports `$fetch` as a module binding captured at boot
// (`export const $fetch = globalThis.$fetch`), so reassigning
// `globalThis.$fetch` in a plugin never intercepts anything. Every client
// API call goes through this instance so a 401 is handled in one place and
// every failed call is logged.
import { errorStatus, useTelemetry } from './telemetry'

const startedAt = new WeakMap<object, number>()

function urlOf(request: unknown): string | undefined {
  return typeof request === 'string' ? request : (request as { url?: string })?.url
}

function describeRequest(request: unknown, options: { method?: string, params?: Record<string, unknown>, query?: Record<string, unknown> }) {
  const start = startedAt.get(options)
  return {
    url: urlOf(request),
    method: options.method ?? 'GET',
    params: options.params ?? options.query,
    duration_ms: start === undefined ? undefined : Math.round(performance.now() - start)
  }
}

const fetchLogged = $fetch.create({
  onRequest({ options }) {
    startedAt.set(options, performance.now())
  },
  onRequestError({ request, options, error }) {
    useTelemetry().warn('api.network_error', { ...describeRequest(request, options), error_message: error?.message })
  },
  onResponseError({ request, options, response }) {
    const statusMessage = (response._data as { statusMessage?: string } | undefined)?.statusMessage
    const context = { ...describeRequest(request, options), status: response.status, status_message: statusMessage }
    if (response.status >= 500) useTelemetry().error('api.request_failed', context)
    else useTelemetry().warn('api.request_failed', context)
  }
})

// Calls still running. A 401 can come from a refresh race with a sibling
// request (Autodesk refresh tokens are single-use) whose response carries
// the new cookies, so the session check waits for those to land first.
let inFlight = 0
let idleWaiters: Array<() => void> = []
const SETTLE_TIMEOUT_MS = 5000

function settled(): Promise<void> {
  if (inFlight === 0) return Promise.resolve()
  return new Promise((resolve) => {
    idleWaiters.push(resolve)
    setTimeout(resolve, SETTLE_TIMEOUT_MS)
  })
}

function done() {
  inFlight--
  if (inFlight > 0) return
  const waiters = idleWaiters
  idleWaiters = []
  waiters.forEach(resolve => resolve())
}

export type SessionState = 'valid' | 'expired' | 'unknown'
let sessionCheck: Promise<SessionState> | undefined

/**
 * One /api/auth/check shared by every request that got a 401 meanwhile.
 * For calls made outside `api` (the export download); `api` uses it itself.
 */
export function checkSession(): Promise<SessionState> {
  sessionCheck ??= settled()
    .then(() => fetchLogged<{ authenticated: boolean }>('/api/auth/check'))
    .then(({ authenticated }): SessionState => authenticated ? 'valid' : 'expired', (): SessionState => 'unknown')
    .finally(() => {
      sessionCheck = undefined
    })
  return sessionCheck
}

let endingSession = false

/** Logs out and returns to the landing page, once. */
export function endSession() {
  if (endingSession) return
  endingSession = true
  $fetch('/api/auth/logout').finally(() => {
    navigateTo('/', { external: true })
  })
}

async function tracked<T>(call: () => Promise<T>): Promise<T> {
  inFlight++
  try {
    return await call()
  } finally {
    done()
  }
}

/**
 * On a 401 the session is checked once (shared by parallel calls) and a GET
 * is retried once before the user is logged out. A failed check (network,
 * 5xx) keeps the user signed in and surfaces the original error.
 */
export const api = (async (request: Parameters<typeof fetchLogged>[0], options?: Parameters<typeof fetchLogged>[1]) => {
  try {
    return await tracked(() => fetchLogged(request, options))
  } catch (error) {
    if (errorStatus(error) !== 401) throw error
    const url = urlOf(request)
    if ((options?.method ?? 'GET').toUpperCase() !== 'GET' || url === '/api/auth/check') {
      endSession()
      throw error
    }
    const state = await checkSession()
    if (state === 'unknown') {
      useTelemetry().warn('api.session_check_failed', { url })
      throw error
    }
    if (state === 'expired') {
      useTelemetry().info('api.session_expired', { url })
      endSession()
      throw error
    }
    try {
      const result = await fetchLogged(request, options)
      useTelemetry().info('api.session_recovered', { url })
      return result
    } catch (retryError) {
      if (errorStatus(retryError) === 401) {
        useTelemetry().warn('api.session_expired', { url, retried: true })
        endSession()
      }
      throw retryError
    }
  }
}) as typeof fetchLogged
