import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  PROVIDER_PAYLOAD_MAX_BODY_BYTES,
  PROVIDER_PAYLOAD_OFF_SWITCH_FILE,
  PROVIDER_PAYLOAD_RETENTION_DAYS,
  beginProviderPayloadCapture,
  captureProviderResponseCopy,
  providerPayloadErrorIdentity,
  providerPayloadCapturePaths,
  pruneExpiredProviderPayloadDays,
  resetProviderPayloadCaptureStateForTests,
  resolveProviderPayloadCaptureConfig,
} from './providerPayloadCapture'

const RUN_ID = '11111111-1111-4111-8111-111111111111'
const ATTEMPT_ID = '22222222-2222-4222-8222-222222222222'
const STARTED_AT = new Date('2026-10-12T09:08:07.006Z')

let root: string

async function listFiles(directory: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) found.push(...(await listFiles(full)))
    else found.push(full)
  }
  return found.sort()
}

beforeEach(async () => {
  // Historical fixture files must not expire as the real calendar advances past retention.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(STARTED_AT)
  resetProviderPayloadCaptureStateForTests()
  root = await mkdtemp(path.join(os.tmpdir(), 'provider-payload-capture-'))
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe('provider payload capture activation', () => {
  it('is on in demo with the default root and off everywhere else', () => {
    expect(resolveProviderPayloadCaptureConfig({ runtimeEnvironment: 'demo' })).toEqual({
      enabled: true,
      root: '/srv/sara/sara-runtime-data/provider-payloads/demo',
      environment: 'demo',
    })
    for (const runtimeEnvironment of ['dev', 'production', '', undefined, 'DEMO ']) {
      expect(resolveProviderPayloadCaptureConfig({ runtimeEnvironment }).enabled).toBe(false)
    }
  })

  it('lets the override move the directory but never enable the capture', () => {
    expect(
      resolveProviderPayloadCaptureConfig({ runtimeEnvironment: 'demo', overrideDir: '/var/x' })
        .root
    ).toBe('/var/x')
    expect(
      resolveProviderPayloadCaptureConfig({ runtimeEnvironment: 'dev', overrideDir: '/var/x' })
    ).toEqual({ enabled: false, root: null, environment: 'dev' })
    // A relative override is ignored rather than resolved against the working directory.
    expect(
      resolveProviderPayloadCaptureConfig({ runtimeEnvironment: 'demo', overrideDir: 'rel' }).root
    ).toBe('/srv/sara/sara-runtime-data/provider-payloads/demo')
  })

  it('returns an inactive handle and writes nothing when disabled', async () => {
    const handle = beginProviderPayloadCapture({ attemptId: ATTEMPT_ID }, '{"model":"m"}', {
      config: { enabled: false, root, environment: 'dev' },
    })
    expect(handle.active).toBe(false)
    expect(await handle.requestReceipt()).toBeNull()
    handle.finish({ responseBody: '{}', httpStatus: 200 })
    await handle.settled()
    expect(await readdir(root)).toEqual([])
  })
})

describe('provider payload capture files', () => {
  it('uses the documented path layout', () => {
    const paths = providerPayloadCapturePaths(
      '/data',
      { attemptId: ATTEMPT_ID, runId: RUN_ID },
      STARTED_AT
    )
    expect(paths.requestFile).toBe(
      `/data/2026-10-12/${RUN_ID}/090807006-${ATTEMPT_ID}.request.json`
    )
    expect(paths.metaFile).toBe(`/data/2026-10-12/${RUN_ID}/090807006-${ATTEMPT_ID}.meta.json`)
    expect(paths.responseFile(true)).toBe(
      `/data/2026-10-12/${RUN_ID}/090807006-${ATTEMPT_ID}.response.json`
    )
    expect(paths.responseFile(false)).toBe(
      `/data/2026-10-12/${RUN_ID}/090807006-${ATTEMPT_ID}.response.txt`
    )
    const unsafe = providerPayloadCapturePaths('/data', { runId: '../../etc' }, STARTED_AT)
    expect(unsafe.directory).toBe('/data/2026-10-12/.._.._etc')
    expect(providerPayloadCapturePaths('/data', { runId: '..' }, STARTED_AT).directory).toBe(
      '/data/2026-10-12/no-run'
    )
    expect(providerPayloadCapturePaths('/data', {}, STARTED_AT).baseName).toBe(
      '090807006-no-attempt'
    )
  })

  it('writes the exact request and response, a meta file, and restrictive modes', async () => {
    const requestBody = JSON.stringify({ model: 'm-1', messages: [{ role: 'user', content: 'ä' }] })
    const responseBody = '{"choices":[{"message":{"content":"ok"}}]}'
    const handle = beginProviderPayloadCapture(
      {
        attemptId: ATTEMPT_ID,
        runId: RUN_ID,
        tenantId: 'tenant-1',
        workload: 'canonical_agent.chat',
        toolRound: 2,
        retryNumber: 0,
        startedAt: STARTED_AT,
      },
      requestBody,
      { config: { enabled: true, root, environment: 'demo' } }
    )
    expect(handle.active).toBe(true)
    handle.finish({ responseBody, httpStatus: 200, endedAt: new Date('2026-10-12T09:08:09.000Z') })
    handle.finish({ responseBody: 'ignored second finish', httpStatus: 500 })
    await handle.settled()

    const directory = path.join(root, '2026-10-12', RUN_ID)
    const base = path.join(directory, `090807006-${ATTEMPT_ID}`)
    expect((await readFile(`${base}.request.json`)).toString('utf8')).toBe(requestBody)
    expect((await readFile(`${base}.response.json`)).toString('utf8')).toBe(
      responseBody
    )
    const meta = JSON.parse(await readFile(`${base}.meta.json`, 'utf8'))
    expect(meta).toMatchObject({
      capture_version: 1,
      status: 'completed',
      attempt_id: ATTEMPT_ID,
      run_id: RUN_ID,
      tenant_id: 'tenant-1',
      workload: 'canonical_agent.chat',
      tool_round: 2,
      retry_number: 0,
      http_status: 200,
      request_bytes: Buffer.byteLength(requestBody),
      response_bytes: Buffer.byteLength(responseBody),
      started_at: '2026-10-12T09:08:07.006Z',
      ended_at: '2026-10-12T09:08:09.000Z',
    })
    expect((await stat(`${base}.meta.json`)).mode & 0o777).toBe(0o600)
    expect((await stat(`${base}.request.json`)).mode & 0o777).toBe(0o600)
    expect((await stat(directory)).mode & 0o777).toBe(0o700)
    expect((await stat(path.join(root, '2026-10-12'))).mode & 0o777).toBe(0o700)
  })

  it('stores a non-JSON response as text and records a failed call without a body', async () => {
    const config = { enabled: true, root, environment: 'demo' }
    const html = beginProviderPayloadCapture(
      { attemptId: 'a1', runId: RUN_ID, startedAt: STARTED_AT },
      '{}',
      { config }
    )
    html.finish({ responseBody: '<html>502</html>', httpStatus: 502 })
    const timeout = beginProviderPayloadCapture(
      { attemptId: 'a2', runId: RUN_ID, startedAt: STARTED_AT },
      '{}',
      { config }
    )
    timeout.finish({ errorClass: 'TimeoutError', errorCode: 'PROVIDER_TIMEOUT' })
    await Promise.all([html.settled(), timeout.settled()])

    const directory = path.join(root, '2026-10-12', RUN_ID)
    expect(
      (await readFile(path.join(directory, '090807006-a1.response.txt'))).toString('utf8')
    ).toBe('<html>502</html>')
    const failed = JSON.parse(
      await readFile(path.join(directory, '090807006-a2.meta.json'), 'utf8')
    )
    expect(failed).toMatchObject({
      status: 'error',
      error_class: 'TimeoutError',
      error_code: 'PROVIDER_TIMEOUT',
      response_bytes: null,
      response_file: null,
    })
    expect((await readdir(directory)).filter((name) => name.startsWith('090807006-a2'))).toEqual([
      '090807006-a2.meta.json',
      '090807006-a2.request.json',
    ])
  })

  it('skips a body above the size limit and says so in the meta file', async () => {
    const tooLarge = 'x'.repeat(PROVIDER_PAYLOAD_MAX_BODY_BYTES + 1)
    const handle = beginProviderPayloadCapture(
      { attemptId: ATTEMPT_ID, startedAt: STARTED_AT },
      tooLarge,
      { config: { enabled: true, root, environment: 'demo' } }
    )
    handle.finish({ responseBody: '{}', httpStatus: 200 })
    await handle.settled()
    const directory = path.join(root, '2026-10-12', 'no-run')
    const meta = JSON.parse(
      await readFile(path.join(directory, `090807006-${ATTEMPT_ID}.meta.json`), 'utf8')
    )
    expect(meta).toMatchObject({
      skipped: 'too_large',
      skipped_parts: ['request'],
      request_bytes: PROVIDER_PAYLOAD_MAX_BODY_BYTES + 1,
      request_file: null,
      max_body_bytes: PROVIDER_PAYLOAD_MAX_BODY_BYTES,
    })
    expect((await readdir(directory)).some((name) => name.includes('.request.'))).toBe(false)
  })

  it('never writes headers, credentials or a query string', async () => {
    const secret = 'sk-never-written-0123456789'
    const response = new Response('{"ok":true}', {
      status: 200,
      headers: { 'x-request-id': secret, 'set-cookie': `session=${secret}` },
    })
    const handle = beginProviderPayloadCapture(
      {
        attemptId: ATTEMPT_ID,
        runId: RUN_ID,
        endpointHost: 'api.example.test',
        endpointPath: '/v1/chat/completions',
        startedAt: STARTED_AT,
      },
      '{"model":"m"}',
      { config: { enabled: true, root, environment: 'demo' } }
    )
    captureProviderResponseCopy(handle, response)
    // The caller still owns an unread original.
    expect(await response.json()).toEqual({ ok: true })
    await vi.waitFor(async () => {
      await handle.settled()
      const names = await readdir(path.join(root, '2026-10-12', RUN_ID))
      expect(names.some((name) => name.endsWith('.response.json'))).toBe(true)
    })
    await handle.settled()
    for (const file of await listFiles(root)) {
      const raw = await readFile(file)
      const content = file.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8')
      expect(content, file).not.toContain(secret)
      expect(content.toLowerCase(), file).not.toContain('authorization')
      expect(content.toLowerCase(), file).not.toContain('x-api-key')
      expect(content, file).not.toContain('?')
    }
  })

  it('never throws and never rejects on an unwritable directory, and warns once', async () => {
    const blocker = path.join(root, 'not-a-directory')
    await writeFile(blocker, 'file in the way')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const config = { enabled: true, root: blocker, environment: 'demo' }
    for (let index = 0; index < 3; index += 1) {
      const handle = beginProviderPayloadCapture(
        { attemptId: `a${index}`, startedAt: STARTED_AT },
        '{"prompt":"must not be logged"}',
        { config }
      )
      expect(() => handle.finish({ responseBody: '{}', httpStatus: 200 })).not.toThrow()
      await expect(handle.settled()).resolves.toBeUndefined()
    }
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('must not be logged')
  })

  it('stops writing while the off-switch file exists', async () => {
    await writeFile(path.join(root, PROVIDER_PAYLOAD_OFF_SWITCH_FILE), '')
    const handle = beginProviderPayloadCapture(
      { attemptId: ATTEMPT_ID, startedAt: STARTED_AT },
      '{}',
      { config: { enabled: true, root, environment: 'demo' } }
    )
    handle.finish({ responseBody: '{}', httpStatus: 200 })
    await handle.settled()
    expect(await readdir(root)).toEqual([PROVIDER_PAYLOAD_OFF_SWITCH_FILE])
  })
})

describe('provider payload retention', () => {
  it('deletes only day directories older than the retention window', async () => {
    const now = new Date('2026-10-20T12:00:00.000Z')
    const keepBoundary = '2026-10-06' // exactly 14 days back: kept
    const expired = '2026-10-05'
    for (const name of [
      expired,
      '2026-01-01',
      keepBoundary,
      '2026-10-20',
      'notes',
      '2026-13-45x',
    ]) {
      await mkdir(path.join(root, name))
      await writeFile(path.join(root, name, 'file'), 'x')
    }
    await writeFile(path.join(root, '2020-01-01'), 'a FILE with a date name is not a day directory')
    expect(PROVIDER_PAYLOAD_RETENTION_DAYS).toBe(14)

    const removed = await pruneExpiredProviderPayloadDays(root, now)

    expect(removed.sort()).toEqual(['2026-01-01', expired])
    expect((await readdir(root)).sort()).toEqual(
      ['2020-01-01', keepBoundary, '2026-10-20', '2026-13-45x', 'notes'].sort()
    )
  })

  it('refuses a relative root', async () => {
    expect(await pruneExpiredProviderPayloadDays('relative/root', new Date())).toEqual([])
  })
})


describe('provider stream failure identity', () => {
  it('retains an unreadable body cause code without recording its private message', async () => {
    const secret = 'sk-private-provider-detail'
    const error = new TypeError(secret, { cause: Object.assign(new Error(secret), { code: 'UND_ERR_SOCKET' }) })
    let finish!: (outcome: unknown) => void
    const result = new Promise<unknown>(done => { finish = done })
    const response = new Response(new ReadableStream({ start(c) { c.error(error) } }),
      { headers: { 'content-type': 'text/event-stream' } })
    captureProviderResponseCopy({ active: true, finish, settled: async () => undefined, requestReceipt: async () => null }, response)
    const outcome = await result
    expect(outcome).toMatchObject({ httpStatus: 200, errorClass: 'TypeError', errorCode: 'UND_ERR_SOCKET', responseSkipped: 'unreadable' })
    expect(JSON.stringify(outcome)).not.toContain(secret)
  })

  it('keeps the exact egress limit code and refuses free-form error codes', () => {
    expect(providerPayloadErrorIdentity(Object.assign(new Error('private body'),
      { name: 'ProviderEgressError', code: 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE' })))
      .toEqual({ errorClass: 'ProviderEgressError', errorCode: 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE' })
    expect(providerPayloadErrorIdentity(Object.assign(new Error(), { code: 'Bearer sk-private' })).errorCode).toBeNull()
  })
})


describe('canonical request reference', () => {
  it('returns the actual full-body file and hash only after its write has settled', async () => {
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content:
      '<known_memory>' + 'TEST full owner text '.repeat(8_000) + '</known_memory><candidates>TEST update</candidates>' }] })
    const handle = beginProviderPayloadCapture({ attemptId: ATTEMPT_ID, runId: RUN_ID, startedAt: STARTED_AT }, body,
      { config: { enabled: true, root, environment: 'demo' } })
    const receipt = await handle.requestReceipt()
    expect(receipt).toEqual({ requestFile: providerPayloadCapturePaths(root, { attemptId: ATTEMPT_ID, runId: RUN_ID }, STARTED_AT).requestFile,
      sha256: createHash('sha256').update(body, 'utf8').digest('hex'), bytes: Buffer.byteLength(body, 'utf8') })
    expect(await readFile(receipt!.requestFile, 'utf8')).toBe(body)
    // Asking for references never creates another owner-text file.
    await handle.requestReceipt()
    expect((await listFiles(root)).filter(file => file.endsWith('.request.json'))).toHaveLength(1)
  })

  it('has no pointer for an oversized body', async () => {
    const handle = beginProviderPayloadCapture({ attemptId: ATTEMPT_ID }, 'x'.repeat(PROVIDER_PAYLOAD_MAX_BODY_BYTES + 1),
      { config: { enabled: true, root, environment: 'demo' } })
    expect(await handle.requestReceipt()).toBeNull()
    expect((await listFiles(root)).some(file => file.endsWith('.request.json'))).toBe(false)
  })

  it('has no pointer when the operator switch suppresses capture', async () => {
    await writeFile(path.join(root, PROVIDER_PAYLOAD_OFF_SWITCH_FILE), '')
    const handle = beginProviderPayloadCapture({ attemptId: ATTEMPT_ID }, '{"model":"m"}',
      { config: { enabled: true, root, environment: 'demo' } })
    expect(await handle.requestReceipt()).toBeNull()
    expect((await listFiles(root)).some(file => file.endsWith('.request.json'))).toBe(false)
  })
})


it('does not return a false request pointer after a canonical write failure', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const blockedRoot = path.join(root, 'not-a-directory')
  await writeFile(blockedRoot, 'fixture')
  const handle = beginProviderPayloadCapture({ attemptId: ATTEMPT_ID }, '{"model":"m"}',
    { config: { enabled: true, root: blockedRoot, environment: 'demo' } })
  expect(await handle.requestReceipt()).toBeNull()
})
