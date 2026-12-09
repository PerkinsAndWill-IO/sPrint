import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Telemetry } from '#shared/telemetry/telemetry'

type Handler = (request: string, options?: { method?: string }) => Promise<unknown>

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { statusCode: status })

let handler: ReturnType<typeof vi.fn<Handler>>
let logout: ReturnType<typeof vi.fn>
let navigateTo: ReturnType<typeof vi.fn>
let telemetry: { info: ReturnType<typeof vi.fn>, warn: ReturnType<typeof vi.fn> }

/** Fresh module state (in-flight count, shared check) for every test. */
async function loadApi() {
  vi.resetModules()
  const { setTelemetry } = await import('../telemetry')
  setTelemetry({ ...telemetry, debug: vi.fn(), error: vi.fn() } as unknown as Telemetry)
  return (await import('../api')).api
}

beforeEach(() => {
  handler = vi.fn<Handler>()
  logout = vi.fn(async () => ({ success: true }))
  navigateTo = vi.fn()
  telemetry = { info: vi.fn(), warn: vi.fn() }
  vi.stubGlobal('$fetch', Object.assign(logout, { create: () => (request: string, options?: { method?: string }) => handler(request, options) }))
  vi.stubGlobal('navigateTo', navigateTo)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const callsTo = (url: string) => handler.mock.calls.filter(([request]) => request === url).length

describe('api 401 handling', () => {
  it('checks the session once for parallel 401s and retries each request', async () => {
    const api = await loadApi()
    const failedOnce = new Set<string>()
    handler.mockImplementation(async (request) => {
      if (request === '/api/auth/check') return { authenticated: true }
      if (!failedOnce.has(request)) {
        failedOnce.add(request)
        throw httpError(401)
      }
      return { url: request }
    })

    await expect(Promise.all([api('/api/auth/me'), api('/api/aps/hubs')]))
      .resolves.toEqual([{ url: '/api/auth/me' }, { url: '/api/aps/hubs' }])
    expect(callsTo('/api/auth/check')).toBe(1)
    expect(callsTo('/api/auth/me')).toBe(2)
    expect(callsTo('/api/aps/hubs')).toBe(2)
    expect(logout).not.toHaveBeenCalled()
    expect(telemetry.info).toHaveBeenCalledWith('api.session_recovered', { url: '/api/aps/hubs' })
  })

  it('waits for requests still in flight before checking the session', async () => {
    const api = await loadApi()
    let finishSibling!: () => void
    handler.mockImplementation(async (request) => {
      if (request === '/api/auth/me') {
        return new Promise((resolve) => {
          finishSibling = () => resolve({ me: true })
        })
      }
      if (request === '/api/auth/check') return { authenticated: true }
      if (callsTo('/api/aps/hubs') === 1) throw httpError(401)
      return { hubs: [] }
    })

    const sibling = api('/api/auth/me')
    const hubs = api('/api/aps/hubs')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(callsTo('/api/auth/check')).toBe(0)

    finishSibling()
    await expect(hubs).resolves.toEqual({ hubs: [] })
    await expect(sibling).resolves.toEqual({ me: true })
    expect(callsTo('/api/auth/check')).toBe(1)
  })

  it('logs out once when the session is gone', async () => {
    const api = await loadApi()
    handler.mockImplementation(async (request) => {
      if (request === '/api/auth/check') return { authenticated: false }
      throw httpError(401)
    })

    const results = await Promise.allSettled([api('/api/auth/me'), api('/api/aps/hubs')])
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(callsTo('/api/auth/me')).toBe(1)
    expect(logout).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/', { external: true }))
  })

  it('logs out when the retry gets a 401 too', async () => {
    const api = await loadApi()
    handler.mockImplementation(async (request) => {
      if (request === '/api/auth/check') return { authenticated: true }
      throw httpError(401)
    })

    await expect(api('/api/aps/hubs')).rejects.toMatchObject({ statusCode: 401 })
    expect(callsTo('/api/aps/hubs')).toBe(2)
    expect(logout).toHaveBeenCalledOnce()
    expect(telemetry.warn).toHaveBeenCalledWith('api.session_expired', { url: '/api/aps/hubs', retried: true })
  })

  it('keeps the user signed in when the session check itself fails', async () => {
    const api = await loadApi()
    handler.mockImplementation(async (request) => {
      if (request === '/api/auth/check') throw httpError(503)
      throw httpError(401)
    })

    await expect(api('/api/aps/hubs')).rejects.toMatchObject({ statusCode: 401 })
    expect(logout).not.toHaveBeenCalled()
    expect(telemetry.warn).toHaveBeenCalledWith('api.session_check_failed', { url: '/api/aps/hubs' })
  })

  it('does not retry a POST', async () => {
    const api = await loadApi()
    handler.mockRejectedValue(httpError(401))

    await expect(api('/api/auth/aps/exchange', { method: 'POST' })).rejects.toMatchObject({ statusCode: 401 })
    expect(handler).toHaveBeenCalledOnce()
    expect(logout).toHaveBeenCalledOnce()
  })

  it('passes other errors through untouched', async () => {
    const api = await loadApi()
    handler.mockRejectedValue(httpError(403))

    await expect(api('/api/aps/projects')).rejects.toMatchObject({ statusCode: 403 })
    expect(handler).toHaveBeenCalledOnce()
    expect(logout).not.toHaveBeenCalled()
  })
})
