import { mkdtempSync, writeFileSync, utimesSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  assertEmailSpeakerBackfillDemoTarget,
  encodeEmailSpeakerBackfillCursor,
  parseEmailSpeakerBackfillArgs,
  readEmailSpeakerBackfillLoadState,
  waitForEmailSpeakerBackfillWindow,
} from './backfill-email-speaker-views'

const account = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const message = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
describe('speaker backfill host operator command', () => {
  it('defaults to read-only traversal of all owner accounts and resumes with an unambiguous account/message cursor', () => {
    expect(parseEmailSpeakerBackfillArgs([])).toMatchObject({
      apply: false,
      refreshSearchVector: false,
      includeRevoked: false,
      accountId: null,
      cursor: null,
      batchSize: 25,
      pauseMs: 15000,
      maxBatches: null,
    })
    expect(parseEmailSpeakerBackfillArgs(['--include-revoked'])).toMatchObject({
      apply: false, includeRevoked: true,
    })
    const cursor = { accountId: account, messageId: message }
    expect(
      parseEmailSpeakerBackfillArgs(['--after', encodeEmailSpeakerBackfillCursor(cursor)]).cursor
    ).toEqual(cursor)
    expect(parseEmailSpeakerBackfillArgs(['--after', `${account}:start`]).cursor).toEqual({
      accountId: account,
      messageId: null,
    })
    expect(parseEmailSpeakerBackfillArgs(['--refresh-search-vector'])).toMatchObject({
      apply: false,
      refreshSearchVector: true,
    })
    expect(parseEmailSpeakerBackfillArgs(['--refresh-search-vector', '--apply'])).toMatchObject({
      apply: true,
      refreshSearchVector: true,
    })
    expect(() => parseEmailSpeakerBackfillArgs(['--tenant', account])).toThrow('ARGUMENTS_INVALID')
    expect(() => parseEmailSpeakerBackfillArgs(['--apply=false'])).toThrow('ARGUMENTS_INVALID')
    expect(() =>
      parseEmailSpeakerBackfillArgs(['--account', account, '--after', `${message}:start`])
    ).toThrow('ARGUMENTS_INVALID')
  })

  it('rejects App/Dev endpoints and URL routing overrides even when marked demo or explicitly applying', () => {
    for (const databaseUrl of [
      'postgresql://synthetic@127.0.0.1:54322/postgres',
      'postgresql://synthetic@127.0.0.1:5432/postgres',
      'postgresql://synthetic@127.0.0.1:55322/postgres?host=127.0.0.1&port=54322',
    ]) {
      expect(() =>
        assertEmailSpeakerBackfillDemoTarget({
          databaseUrl,
          runtimeEnvironment: 'demo',
          apply: false,
        })
      ).toThrow('DEMO_ONLY')
    }
    const databaseUrl = 'postgresql://synthetic@127.0.0.1:55322/postgres'
    expect(() =>
      assertEmailSpeakerBackfillDemoTarget({ databaseUrl, runtimeEnvironment: 'dev', apply: false })
    ).toThrow('DEMO_ONLY')
    expect(() =>
      assertEmailSpeakerBackfillDemoTarget({ databaseUrl, runtimeEnvironment: 'demo', apply: true })
    ).toThrow('DEMO_ONLY')
    expect(() =>
      assertEmailSpeakerBackfillDemoTarget({
        databaseUrl,
        runtimeEnvironment: 'demo',
        apply: false,
      })
    ).not.toThrow()
    expect(() =>
      assertEmailSpeakerBackfillDemoTarget({
        databaseUrl,
        runtimeEnvironment: 'demo',
        apply: true,
        expectedDatabase: '127.0.0.1:55322/postgres',
      })
    ).not.toThrow()
  })
})

describe('speaker backfill operator throttling', () => {
  it('accepts the four-batch probe and rejects invalid pause/limit values', () => {
    expect(
      parseEmailSpeakerBackfillArgs([
        '--batch-size',
        '25',
        '--pause-ms',
        '15000',
        '--max-batches',
        '4',
      ])
    ).toMatchObject({ batchSize: 25, pauseMs: 15000, maxBatches: 4 })
    for (const [option, values] of [
      ['--pause-ms', ['-1', 'NaN', '1.5', '9007199254740992']],
      ['--max-batches', ['0', '-1', 'NaN', '1.5', '9007199254740992']],
    ] as const)
      for (const value of values)
        expect(() => parseEmailSpeakerBackfillArgs([option, value])).toThrow('ARGUMENTS_INVALID')
    expect(parseEmailSpeakerBackfillArgs(['--pause-ms', '0']).pauseMs).toBe(0)
  })

  it('waits 30s for load > 8 and for publish announcements even at low load, then admits load exactly 8', async () => {
    const signal = new AbortController().signal
    const readState = vi
      .fn()
      .mockResolvedValueOnce({ load1: 8.1, publishNote: null })
      .mockResolvedValueOnce({ load1: 2, publishNote: 'devmaster-PUBLISH-IN-2MIN.md' })
      .mockResolvedValueOnce({ load1: 8, publishNote: null })
    const wait = vi.fn().mockResolvedValue(undefined),
      report = vi.fn()
    expect(
      await waitForEmailSpeakerBackfillWindow({ signal, pauseMs: 15000, readState, wait, report })
    ).toEqual({ load1: 8, publishNote: null })
    expect(wait.mock.calls.map((call) => call[0])).toEqual([15000, 30000, 30000])
    expect(report).toHaveBeenCalledTimes(2)
    expect(readState).toHaveBeenCalledTimes(3)
  })

  it.each([0, 15000])(
    'interrupts %sms pause/load waits without admitting another batch',
    async (pauseMs) => {
      const controller = new AbortController(),
        readState = vi.fn().mockResolvedValue({ load1: 9, publishNote: null })
      const promise = waitForEmailSpeakerBackfillWindow({
        signal: controller.signal,
        pauseMs,
        readState,
        report: vi.fn(),
      })
      controller.abort()
      expect(await promise).toBeNull()
      expect(
        await waitForEmailSpeakerBackfillWindow({
          signal: controller.signal,
          pauseMs: 0,
          readState,
          report: vi.fn(),
        })
      ).toBeNull()
    }
  )

  it('fails closed when the load/publish state cannot be read', async () => {
    const failure = new Error('filesystem unavailable')
    await expect(
      waitForEmailSpeakerBackfillWindow({
        signal: new AbortController().signal,
        pauseMs: 0,
        readState: vi.fn().mockRejectedValue(failure),
        report: vi.fn(),
      })
    ).rejects.toBe(failure)
  })

  it('uses recent publish files only, ignoring unrelated notes and expired announcements', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'speaker-throttle-'))
    const now = Date.now(),
      old = join(directory, 'a-PUBLISH-IN-2MIN.md'),
      fresh = join(directory, 'b-PUBLISH-IN-2MIN.md')
    try {
      writeFileSync(old, '')
      utimesSync(old, new Date(now - 601000), new Date(now - 601000))
      writeFileSync(join(directory, 'unrelated.md'), '')
      expect((await readEmailSpeakerBackfillLoadState(now, directory)).publishNote).toBeNull()
      writeFileSync(fresh, '')
      utimesSync(fresh, new Date(now - 599000), new Date(now - 599000))
      expect((await readEmailSpeakerBackfillLoadState(now, directory)).publishNote).toBe(
        'b-PUBLISH-IN-2MIN.md'
      )
      expect(
        (await readEmailSpeakerBackfillLoadState(now + 2000, directory)).publishNote
      ).toBeNull()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
