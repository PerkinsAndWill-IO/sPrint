import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { computed, reactive, ref, shallowRef } from 'vue'
import { computeDownloadBaseName } from '../../utils/download-name'

const capture = vi.fn()
const checkSession = vi.fn()
const endSession = vi.fn()
let derivatives: ReturnType<typeof import('../useDerivatives').useDerivatives>

beforeAll(async () => {
  for (const [name, value] of Object.entries({ computed, reactive, ref, shallowRef, computeDownloadBaseName })) vi.stubGlobal(name, value)
  vi.stubGlobal('useTelemetry', () => ({ track: capture, error: vi.fn(), warn: vi.fn(), info: vi.fn() }))
  vi.stubGlobal('checkSession', checkSession)
  vi.stubGlobal('endSession', endSession)
  const { useDerivatives } = await import('../useDerivatives')
  derivatives = useDerivatives()
})

afterEach(() => {
  derivatives.clearAll()
  capture.mockClear()
  checkSession.mockReset()
  endSession.mockReset()
})

afterAll(() => vi.unstubAllGlobals())

describe('exportSelected errors', () => {
  it('shows and captures the HTTP status when the server sends an empty statusText', async () => {
    derivatives.selectedFiles.set('model', {
      itemId: 'model', projectId: 'project', name: 'Interiors.rvt', urn: 'model',
      loading: false, error: null, viewSets: [], revitVersion: 2024, revitVersionSupported: true,
      derivatives: [{ guid: 'sheet', name: 'Sheet 1', urn: 'sheet.pdf', format: 'pdf', mimeType: 'application/pdf', viewSets: [], active: true }]
    })
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ statusMessage: 'Internal Server Error' }), { status: 500 }))

    await derivatives.exportSelected()

    expect(derivatives.exportError.value).toBe('Download failed (HTTP 500): Internal Server Error')
    expect(capture).toHaveBeenCalledWith('export_failed', expect.objectContaining({
      error: 'Download failed (HTTP 500): Internal Server Error', http_status: 500, file_count: 1, total_derivatives: 1
    }))
    expect(derivatives.exporting.value).toBe(false)
  })
})

describe('exportSelected on a 401', () => {
  const selectModel = () => derivatives.selectedFiles.set('model', {
    itemId: 'model', projectId: 'project', name: 'Interiors.rvt', urn: 'model',
    loading: false, error: null, viewSets: [], revitVersion: 2024, revitVersionSupported: true,
    derivatives: [{ guid: 'sheet', name: 'Sheet 1', urn: 'sheet.pdf', format: 'pdf', mimeType: 'application/pdf', viewSets: [], active: true }]
  })

  it('checks the session and retries the export once instead of logging out', async () => {
    selectModel()
    checkSession.mockResolvedValue('valid')
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response('%PDF', { status: 200, headers: { 'Content-Type': 'application/pdf' } }))
    vi.stubGlobal('fetch', fetch)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    await derivatives.exportSelected()

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(checkSession).toHaveBeenCalledOnce()
    expect(endSession).not.toHaveBeenCalled()
    expect(derivatives.downloadComplete.value).toBe(true)
  })

  it('logs out when the session is gone', async () => {
    selectModel()
    checkSession.mockResolvedValue('expired')
    const fetch = vi.fn(async () => new Response(null, { status: 401 }))
    vi.stubGlobal('fetch', fetch)

    await derivatives.exportSelected()

    expect(fetch).toHaveBeenCalledOnce()
    expect(endSession).toHaveBeenCalledOnce()
    expect(capture).toHaveBeenCalledWith('export_failed', expect.objectContaining({ error: 'session expired', http_status: 401 }))
  })

  it('keeps the user signed in when the session check fails', async () => {
    selectModel()
    checkSession.mockResolvedValue('unknown')
    vi.stubGlobal('fetch', async () => new Response(null, { status: 401 }))

    await derivatives.exportSelected()

    expect(endSession).not.toHaveBeenCalled()
    expect(derivatives.exportError.value).toContain('could not confirm your session')
  })
})
