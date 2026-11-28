import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createError, type H3Event } from 'h3'
import type { Telemetry } from '#shared/telemetry/telemetry'
import { apsFetch, getApsAccessToken } from '../../utils/aps'

// Each test uses its own refresh token: shared refreshes are kept per token
let seq = 0
const nextToken = (name: string) => `${name}-${++seq}`

function fakeLog() {
  const calls = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), captureException: vi.fn() }
  return { calls, log: calls as unknown as Telemetry }
}

interface FakeEvent {
  cookies: Record<string, string | undefined>
  set: Record<string, string>
  context: Record<string, unknown>
}

function fakeEvent(cookies: Record<string, string | undefined>) {
  const { calls, log } = fakeLog()
  const event: FakeEvent = { cookies, set: {}, context: { telemetry: log } }
  return { event, calls, h3: event as unknown as H3Event }
}

function tokenResponse(body: object, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

const apsError = (status: number) => Object.assign(new Error(`APS ${status}`), { status, data: { errors: [{ code: 'AUTH-006', detail: 'The token is not valid' }] } })

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('createError', createError)
  vi.stubGlobal('useRuntimeConfig', () => ({ apsClientId: 'id', apsClientSecret: 'secret', public: {} }))
  vi.stubGlobal('getCookie', (event: FakeEvent, name: string) => event.cookies[name])
  vi.stubGlobal('setCookie', (event: FakeEvent, name: string, value: string) => {
    event.set[name] = value
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('token refresh', () => {
  it('shares one refresh between concurrent requests with the same refresh token', async () => {
    const refresh = nextToken('refresh')
    let answer!: (r: Response) => void
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => {
      answer = resolve
    }))
    const a = fakeEvent({ aps_refresh_token: refresh })
    const b = fakeEvent({ aps_refresh_token: refresh })

    const tokens = Promise.all([getApsAccessToken(a.h3), getApsAccessToken(b.h3)])
    answer(tokenResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }))

    await expect(tokens).resolves.toEqual(['new-access', 'new-access'])
    expect(fetchMock).toHaveBeenCalledOnce()
    // Both responses carry the new cookies
    for (const { event } of [a, b]) {
      expect(event.set).toEqual({ aps_access_token: 'new-access', aps_refresh_token: 'new-refresh' })
    }
    expect(b.calls.info).toHaveBeenCalledWith('auth.refresh_deduped')
  })

  it('reuses a finished refresh for a request that still carries the old cookie', async () => {
    const refresh = nextToken('refresh')
    fetchMock.mockResolvedValue(tokenResponse({ access_token: 'new-access', refresh_token: 'new-refresh' }))
    await getApsAccessToken(fakeEvent({ aps_refresh_token: refresh }).h3)

    const late = fakeEvent({ aps_refresh_token: refresh })
    await expect(getApsAccessToken(late.h3)).resolves.toBe('new-access')
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(late.event.set.aps_refresh_token).toBe('new-refresh')
  })

  it('answers 401 on invalid_grant without clearing cookies', async () => {
    fetchMock.mockResolvedValue(tokenResponse({ error: 'invalid_grant', error_description: 'The refresh token is invalid' }, 400))
    const { event, calls, h3 } = fakeEvent({ aps_refresh_token: nextToken('refresh') })

    await expect(getApsAccessToken(h3)).rejects.toMatchObject({ statusCode: 401 })
    expect(event.set).toEqual({})
    expect(calls.warn).toHaveBeenCalledWith('auth.refresh_failed', expect.objectContaining({ aps_status: 400, aps_error_code: 'invalid_grant', outcome: 'rejected' }))
  })

  it('answers 503 and keeps the session when Autodesk fails or is unreachable', async () => {
    const refresh = nextToken('refresh')
    fetchMock.mockResolvedValueOnce(tokenResponse({ message: 'Service Unavailable' }, 503))
    const first = fakeEvent({ aps_refresh_token: refresh })
    await expect(getApsAccessToken(first.h3)).rejects.toMatchObject({ statusCode: 503 })
    expect(first.calls.warn).toHaveBeenCalledWith('auth.refresh_failed', expect.objectContaining({ aps_status: 503, outcome: 'transient' }))
    expect(first.event.set).toEqual({})

    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(getApsAccessToken(fakeEvent({ aps_refresh_token: refresh }).h3)).rejects.toMatchObject({ statusCode: 503 })

    // A failed refresh is not reused: the next request tries again
    fetchMock.mockResolvedValueOnce(tokenResponse({ access_token: 'new-access' }))
    await expect(getApsAccessToken(fakeEvent({ aps_refresh_token: refresh }).h3)).resolves.toBe('new-access')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('answers 401 when there is no refresh cookie', async () => {
    await expect(getApsAccessToken(fakeEvent({}).h3)).rejects.toMatchObject({ statusCode: 401 })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('apsFetch on an APS 401', () => {
  it('refreshes and retries once', async () => {
    fetchMock.mockResolvedValue(tokenResponse({ access_token: 'fresh', refresh_token: 'fresh-refresh' }))
    const $fetch = vi.fn()
      .mockRejectedValueOnce(apsError(401))
      .mockResolvedValueOnce({ data: [] })
    vi.stubGlobal('$fetch', $fetch)
    const { event, h3 } = fakeEvent({ aps_access_token: 'stale', aps_refresh_token: nextToken('refresh') })
    const { calls, log } = fakeLog()

    await expect(apsFetch(h3, '/project/v1/hubs', undefined, log)).resolves.toEqual({ data: [] })
    expect($fetch.mock.calls.map(([, options]) => options.headers.Authorization)).toEqual(['Bearer stale', 'Bearer fresh'])
    expect(event.set.aps_access_token).toBe('fresh')
    expect(calls.info).toHaveBeenCalledWith('aps.request_retried', expect.objectContaining({ aps_status: 401, aps_error_code: 'AUTH-006' }))
    expect(calls.warn).not.toHaveBeenCalled()
  })

  it('answers 403 with the APS error when the retry is refused too', async () => {
    fetchMock.mockResolvedValue(tokenResponse({ access_token: 'fresh' }))
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue(apsError(401)))
    const { h3 } = fakeEvent({ aps_access_token: 'stale', aps_refresh_token: nextToken('refresh') })
    const { calls, log } = fakeLog()

    await expect(apsFetch(h3, '/project/v1/hubs', undefined, log)).rejects.toMatchObject({
      statusCode: 403,
      statusMessage: 'APS API error (401)',
      data: { aps_status: 401, aps_error_code: 'AUTH-006' }
    })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(calls.warn).toHaveBeenCalledWith('aps.request_failed', expect.objectContaining({ aps_status: 401, retried: true }))
  })

  it('does not refresh again when a parallel call already renewed the token', async () => {
    fetchMock.mockResolvedValue(tokenResponse({ access_token: 'fresh', refresh_token: 'fresh-refresh' }))
    const $fetch = vi.fn(async (_url: string, options: { headers: { Authorization: string } }) => {
      if (options.headers.Authorization === 'Bearer stale') throw apsError(401)
      return { ok: true }
    })
    vi.stubGlobal('$fetch', $fetch)
    const { h3 } = fakeEvent({ aps_access_token: 'stale', aps_refresh_token: nextToken('refresh') })

    await expect(Promise.all([
      apsFetch(h3, '/project/v1/hubs/a'),
      apsFetch(h3, '/project/v1/hubs/b')
    ])).resolves.toEqual([{ ok: true }, { ok: true }])
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('does not refresh once the response headers are sent (a stream)', async () => {
    const $fetch = vi.fn().mockRejectedValue(apsError(401))
    vi.stubGlobal('$fetch', $fetch)
    const { event, h3 } = fakeEvent({ aps_access_token: 'stale', aps_refresh_token: nextToken('refresh') })
    Object.assign(event, { node: { res: { headersSent: true } } })

    await expect(apsFetch(h3, '/data/v1/projects/p/folders/f/search')).rejects.toMatchObject({ statusCode: 403 })
    expect($fetch).toHaveBeenCalledOnce()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(event.set).toEqual({})
  })

  it('answers 403 without a retry when given a bare token', async () => {
    const $fetch = vi.fn().mockRejectedValue(apsError(401))
    vi.stubGlobal('$fetch', $fetch)

    await expect(apsFetch('token', '/project/v1/hubs')).rejects.toMatchObject({ statusCode: 403 })
    expect($fetch).toHaveBeenCalledOnce()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
