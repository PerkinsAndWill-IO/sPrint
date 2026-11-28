import type { H3Event } from 'h3'
import type { Telemetry } from '#shared/telemetry/telemetry'
import type { ApsRegion } from '#shared/aps/region'
import { getServerTelemetry, markLogged, useRequestTelemetry } from './telemetry'

const APS_BASE_URL = 'https://developer.api.autodesk.com'

interface ApsTokens {
  access_token: string
  refresh_token?: string
  expires_in?: number
}

/** Tokens this request already refreshed to; newer than its cookies. */
interface RequestTokens {
  access?: string
  refresh?: string
}

function requestTokens(event: H3Event): RequestTokens {
  event.context.apsTokens ??= {}
  return event.context.apsTokens as RequestTokens
}

function currentAccessToken(event: H3Event): string | undefined {
  return requestTokens(event).access ?? getCookie(event, 'aps_access_token')
}

/**
 * Autodesk refresh tokens are single-use. Requests that arrive together once
 * the access cookie has expired (/api/auth/me and /api/aps/hubs on load) share
 * one refresh per refresh token, and a finished refresh is reused for a minute
 * for requests that still carry the old cookie. Per server instance only:
 * requests on other instances can still race, which the client absorbs by
 * checking the session once before logging out (app/utils/api.ts).
 */
const refreshes = new Map<string, Promise<ApsTokens>>()
const REFRESH_REUSE_MS = 60_000

async function requestRefresh(event: H3Event, refreshToken: string): Promise<ApsTokens> {
  const config = useRuntimeConfig(event)
  const clientId = config.apsClientId
  const clientSecret = config.apsClientSecret

  if (!clientId || !clientSecret) {
    throw createError({ statusCode: 500, statusMessage: 'APS configuration missing' })
  }

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
  const tokenData = new URLSearchParams()
  tokenData.append('grant_type', 'refresh_token')
  tokenData.append('refresh_token', refreshToken)

  const started = Date.now()
  const log = useRequestTelemetry(event)
  let tokenResponse: Response
  try {
    tokenResponse = await fetch(`${APS_BASE_URL}/authentication/v2/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Basic ${credentials}`
      },
      body: tokenData.toString()
    })
  } catch (err) {
    log.warn('auth.refresh_failed', {
      aps_path: '/authentication/v2/token',
      outcome: 'transient',
      network_error: true,
      aps_error_message: err instanceof Error ? err.message : String(err),
      duration_ms: Date.now() - started
    })
    throw markLogged(createError({ statusCode: 503, statusMessage: 'Could not reach Autodesk to renew the session' }))
  }

  if (!tokenResponse.ok) {
    const body = await tokenResponse.text().catch(() => '')
    // 400/401 (invalid_grant and friends): Autodesk rejected the refresh
    // token. Anything else (429, 5xx) is transient and keeps the session.
    const rejected = tokenResponse.status === 400 || tokenResponse.status === 401
    log.warn('auth.refresh_failed', {
      aps_path: '/authentication/v2/token',
      aps_status: tokenResponse.status,
      outcome: rejected ? 'rejected' : 'transient',
      ...parseApsError(body),
      duration_ms: Date.now() - started
    })
    // Cookies are left alone: another request may already have refreshed
    // them, and clearing them here would undo that. Logout clears them.
    throw markLogged(rejected
      ? createError({ statusCode: 401, statusMessage: 'Session expired, please log in again' })
      : createError({ statusCode: 503, statusMessage: 'Could not renew the Autodesk session, please try again' }))
  }

  return await tokenResponse.json() as ApsTokens
}

async function refreshAccessToken(event: H3Event): Promise<string> {
  const refreshToken = requestTokens(event).refresh ?? getCookie(event, 'aps_refresh_token')
  if (!refreshToken) {
    throw createError({ statusCode: 401, statusMessage: 'Not authenticated' })
  }

  let pending = refreshes.get(refreshToken)
  if (pending) {
    useRequestTelemetry(event).info('auth.refresh_deduped')
  } else {
    pending = requestRefresh(event, refreshToken)
    refreshes.set(refreshToken, pending)
    pending.then(
      () => setTimeout(() => refreshes.delete(refreshToken), REFRESH_REUSE_MS).unref?.(),
      () => refreshes.delete(refreshToken)
    )
  }
  const tokens = await pending
  const expiresIn = tokens.expires_in || 3600

  setCookie(event, 'aps_access_token', tokens.access_token, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    maxAge: expiresIn - 60
  })

  if (tokens.refresh_token) {
    setCookie(event, 'aps_refresh_token', tokens.refresh_token, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: 60 * 60 * 24 * 30
    })
  }

  const current = requestTokens(event)
  current.access = tokens.access_token
  current.refresh = tokens.refresh_token ?? refreshToken
  return tokens.access_token
}

export async function getApsAccessToken(event: H3Event): Promise<string> {
  const token = currentAccessToken(event)
  if (token) {
    return token
  }
  // Access token expired — try refreshing
  return await refreshAccessToken(event)
}

/**
 * A new access token after APS rejected `rejected`. When another call in
 * this request already replaced it, that token is used without refreshing
 * again.
 */
async function renewAccessToken(event: H3Event, rejected: string): Promise<string> {
  const current = currentAccessToken(event)
  if (current && current !== rejected) return current
  return await refreshAccessToken(event)
}

/**
 * Model Derivative routing. EMEA keeps its dedicated `/regions/eu/` URI
 * (where the `region` header is ignored); every other region uses the
 * global URI plus the `region` header (regionHeader). Model Derivative
 * change history, 2023-12-01 and 2025-06-30:
 * https://aps.autodesk.com/en/docs/model-derivative/v2/change_history
 */
export function modelDerivativePath(path: string, region?: ApsRegion): string {
  if (region === 'EMEA') {
    return path.replace('/modelderivative/v2/', '/modelderivative/v2/regions/eu/')
  }
  return path
}

/**
 * Model Derivative `region` header (US, EMEA, AUS, CAN, DEU, IND, JPN, GBR).
 * US is the default, so it is left out.
 * https://aps.autodesk.com/en/docs/model-derivative/v2/reference/urn-manifest-derivativeurn-GET
 */
export function regionHeader(region?: ApsRegion): Record<string, string> {
  if (region && region !== 'US') {
    return { Region: region }
  }
  return {}
}

export function buildApsUrl(path: string): string {
  if (path.startsWith('http')) {
    const parsed = new URL(path)
    if (parsed.hostname !== 'developer.api.autodesk.com') {
      throw new Error(`Blocked request to non-APS domain: ${parsed.hostname}`)
    }
    return path
  }
  return `${APS_BASE_URL}${path}`
}

export function sanitizeApsError(statusCode: number, _detail: unknown): string {
  return `APS API error (${statusCode})`
}

export interface ApsErrorDetail {
  aps_error_code?: string
  aps_error_message?: string
}

/**
 * Pulls the error code and message out of an APS error body. APS services
 * answer in several shapes: JSON:API `errors[]` (Data Management),
 * `developerMessage`/`errorCode` (legacy), `code`/`message`, OAuth
 * `error`/`error_description`, and Model Derivative `diagnostic`.
 * Server-side logging only; the client gets sanitizeApsError (plus the
 * error code when apsFetch turns an APS 401 into a 403).
 */
export function parseApsError(body: unknown): ApsErrorDetail {
  let data = body
  if (typeof body === 'string') {
    try {
      data = JSON.parse(body)
    } catch {
      return body ? { aps_error_message: body.slice(0, 500) } : {}
    }
  }
  if (!data || typeof data !== 'object') return {}
  const d = data as Record<string, unknown>
  const first = Array.isArray(d.errors) ? d.errors[0] as Record<string, unknown> | undefined : undefined
  const str = (...values: unknown[]) => {
    const found = values.find(v => (typeof v === 'string' && v) || typeof v === 'number')
    return found === undefined ? undefined : String(found)
  }
  return {
    aps_error_code: str(first?.code, d.errorCode, d.code, d.error),
    aps_error_message: str(first?.detail, first?.title, d.developerMessage, d.userMessage, d.message, d.error_description, d.diagnostic, d.reason)
  }
}

/**
 * Logs a failed APS call: warn for 4xx; error plus an Error Tracking
 * exception for 5xx and network failures. Callers mark the thrown error as
 * logged, so the Nitro error hook does not report it a second time.
 */
export function logApsFailure(log: Telemetry | undefined, context: { aps_status?: number, aps_path?: unknown } & Record<string, unknown>) {
  const logger = log ?? getServerTelemetry()
  if (context.aps_status && context.aps_status < 500) {
    logger.warn('aps.request_failed', context)
    return
  }
  logger.error('aps.request_failed', context)
  logger.captureException(new Error(`APS request failed (${context.aps_status ?? 'network error'}) ${String(context.aps_path ?? '')}`.trim()), context)
}

/** APS path without the host, for logs. */
function apsPathOf(url: string): string {
  return url.startsWith(APS_BASE_URL) ? url.slice(APS_BASE_URL.length) : url
}

/**
 * Who an APS call runs as: the request (preferred; its token is read from
 * the cookies and renewed when APS rejects it) or a bare access token.
 */
export type ApsAuth = H3Event | string

/**
 * GET an APS endpoint as the user. Every failure is logged with the APS path,
 * HTTP status, APS error code/message, region and duration; pass the route's
 * telemetry (useRequestTelemetry) so the line also carries the route, user
 * and hub/project ids. Callers see only the sanitized status.
 *
 * An APS 401 refreshes the token and retries once (when `auth` is the
 * request). If APS still answers 401 the caller gets a 403: the sPrint
 * session is fine, APS refused this call, so the UI shows the error in place
 * instead of logging the user out.
 */
export async function apsFetch<T>(auth: ApsAuth, path: string, region?: ApsRegion, log?: Telemetry): Promise<T> {
  const url = buildApsUrl(path)
  const event = typeof auth === 'string' ? undefined : auth
  let token = event ? await getApsAccessToken(event) : auth as string
  let retried = false
  for (;;) {
    const started = Date.now()
    try {
      const result = await $fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          ...regionHeader(region)
        }
      }) as T
      log?.debug('aps.request', { aps_path: apsPathOf(url), region, duration_ms: Date.now() - started, retried: retried || undefined })
      return result
    } catch (err: unknown) {
      const fetchErr = err as { status?: number, data?: unknown, message?: string }
      const detail = parseApsError(fetchErr.data ?? fetchErr.message)
      // A refresh after the headers went out (a stream) would rotate the
      // refresh token without delivering the new cookies, so it is skipped
      if (fetchErr.status === 401 && event && !event.node?.res?.headersSent && !retried) {
        retried = true
        log?.info('aps.request_retried', { aps_path: apsPathOf(url), aps_status: 401, ...detail, region })
        token = await renewAccessToken(event, token)
        continue
      }
      logApsFailure(log, {
        aps_path: apsPathOf(url),
        aps_status: fetchErr.status,
        ...detail,
        region,
        retried: retried || undefined,
        duration_ms: Date.now() - started,
        network_error: fetchErr.status ? undefined : true
      })
      const status = fetchErr.status || 502
      const refused = status === 401
      throw markLogged(createError({
        statusCode: refused ? 403 : status,
        statusMessage: sanitizeApsError(status, fetchErr.data),
        data: refused ? { aps_status: 401, aps_error_code: detail.aps_error_code } : undefined
      }))
    }
  }
}

/**
 * GET an APS endpoint where a 4xx is an expected answer, not a failure (for
 * example probing which hub holds a project). Returns undefined instead of
 * throwing. 403/404 (not this resource) are logged at debug only; anything
 * else (401, 429, 5xx, network) is logged as a failure, still without
 * throwing.
 */
export async function apsTryFetch<T>(auth: ApsAuth, path: string, log?: Telemetry): Promise<T | undefined> {
  const url = buildApsUrl(path)
  const token = typeof auth === 'string' ? auth : await getApsAccessToken(auth)
  const started = Date.now()
  try {
    return await $fetch(url, { headers: { Authorization: `Bearer ${token}` } }) as T
  } catch (err: unknown) {
    const fetchErr = err as { status?: number, data?: unknown, message?: string }
    const context = { aps_path: apsPathOf(url), aps_status: fetchErr.status, duration_ms: Date.now() - started }
    if (fetchErr.status === 403 || fetchErr.status === 404) {
      log?.debug('aps.probe_miss', context)
    } else {
      logApsFailure(log, { ...context, ...parseApsError(fetchErr.data ?? fetchErr.message), network_error: fetchErr.status ? undefined : true })
    }
    return undefined
  }
}
