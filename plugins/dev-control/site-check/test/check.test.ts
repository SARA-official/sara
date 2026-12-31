import { describe, expect, it } from 'vitest'

import type {
  StorageStatement,
  StorageStatementResult,
  WorkItemStoragePort,
} from '../../work-items/src/store.js'
import {
  SITE_CHECK_MAX_CHECKS,
  SITE_REPORT_EVENT_TYPE,
  runSiteCheck,
  type FetchedResponse,
  type SiteFetchPort,
} from '../src/check.js'

/**
 * PLG-L04: `site.check` without a runner -- which URLs are checked, that every URL is listed with
 * its result or reason, the fixed decision id, and what the (fake) network port answered.
 */
const TENANT = '11111111-1111-4111-8111-111111111111'
const MESSAGE = '22222222-2222-4222-8222-222222222222'
const T0 = Date.parse('2026-09-29T10:00:00.000Z')

const inputOf = (urls: string[], urlsOmitted = 0) => ({
  trigger_input_version: 1,
  invocation_type: 'core_event',
  event: {
    type: SITE_REPORT_EVENT_TYPE,
    data: {
      email_message_id: MESSAGE,
      received_at: '2026-09-29T09:58:00.000Z',
      urls,
      urls_omitted: urlsOmitted,
    },
  },
})

const result = (rows: Record<string, unknown>[] = []) =>
  ({ rows, row_count: rows.length, truncated: false }) satisfies StorageStatementResult

const fakeStorage = (existing: Record<string, unknown>[] = []) => {
  const transactions: StorageStatement[][] = []
  const port: WorkItemStoragePort = {
    query: async () => result(existing),
    transaction: async (statements) => {
      transactions.push([...statements])
      return { statements: statements.map(() => result([{ revision: 1 }])) }
    },
  }
  return { port, transactions }
}

/** Answers by target; a thrown `{ code }` is how the SDK surfaces a capability refusal. */
const fakeFetch = (answers: Record<string, number | { code: string } | [number, string]>) => {
  const targets: string[] = []
  const fetch: SiteFetchPort = async (target): Promise<FetchedResponse> => {
    targets.push(target)
    const answer = answers[target]
    if (answer === undefined)
      throw Object.assign(new Error('refused'), { code: 'PLUGIN_CAPABILITY_DENIED' })
    if (typeof answer === 'number') return { status: answer, headers: {} }
    if (Array.isArray(answer)) return { status: answer[0], headers: { location: [answer[1]] } }
    throw Object.assign(new Error('failed'), answer)
  }
  return { fetch, targets }
}

const settings = { sites: ['shop.example.at', 'example.com'] }

describe('site.check (PLG-L04)', () => {
  it('checks listed hosts over https without query or fragment, and lists every other URL with its reason', async () => {
    const storage = fakeStorage()
    const network = fakeFetch({
      'https://shop.example.at/cart': 503,
      'https://www.example.com/': [301, '/de/'],
    })
    const outcome = await runSiteCheck(
      inputOf([
        'https://shop.example.at/cart?token=secret#x',
        'http://www.example.com',
        'other.example.org/page',
        'http://192.168.1.10/admin',
        'ftp://shop.example.at/file',
      ]),
      { storage: storage.port, tenantId: TENANT, settings, fetch: network.fetch, nowMs: () => T0 }
    )
    expect(network.targets.sort()).toEqual([
      'https://shop.example.at/cart',
      'https://www.example.com/',
    ])
    expect(outcome?.outcome).toBe('asked')
    if (outcome?.outcome !== 'asked') return
    expect(outcome.decision_id).toBe(`site-report:${MESSAGE}`)
    const decision = outcome.written.decision
    expect(decision.id).toBe(`site-report:${MESSAGE}`)
    expect(decision.title).toBe('Website-Meldung: shop.example.at, www.example.com')
    expect(decision.options.map((option) => option.label)).toEqual([
      'Behebung einplanen',
      'Kein Problem',
      'Eskalieren',
    ])
    expect(decision.recipients).toEqual([
      { kind: 'host', id: 'shop.example.at', label: 'shop.example.at' },
      { kind: 'host', id: 'www.example.com', label: 'www.example.com' },
    ])
    expect(decision.question.split('\n')).toEqual([
      `E-Mail-Nachricht ${MESSAGE}, empfangen 2026-09-29T09:58:00.000Z`,
      'https://shop.example.at/cart?token=secret#x — HTTP 503, 0 ms',
      'http://www.example.com — HTTP 301 → https://www.example.com/de/, 0 ms',
      'other.example.org/page — nicht geprüft: keine konfigurierte Website',
      'http://192.168.1.10/admin — nicht geprüft: IP-Adresse statt Hostname',
      'ftp://shop.example.at/file — nicht geprüft: kein http(s)-Link',
    ])
    expect(storage.transactions).toHaveLength(1)
  })

  it('reports a policy refusal, a fetch failure, the check limit and omitted URLs instead of dropping them', async () => {
    const urls = Array.from(
      { length: SITE_CHECK_MAX_CHECKS + 2 },
      (_, index) => `https://shop.example.at/p${index}`
    )
    const network = fakeFetch({
      'https://shop.example.at/p0': 200,
      'https://shop.example.at/p1': { code: 'PLUGIN_DISPATCH_TIMEOUT' },
      // p2 is not answered: the fake port refuses it like Core's host allowlist would.
      'https://shop.example.at/p3': 200,
      'https://shop.example.at/p4': 200,
    })
    const outcome = await runSiteCheck(inputOf(urls, 3), {
      storage: fakeStorage().port,
      tenantId: TENANT,
      settings,
      fetch: network.fetch,
      nowMs: () => T0,
    })
    expect(network.targets).toHaveLength(SITE_CHECK_MAX_CHECKS)
    if (outcome?.outcome !== 'asked') throw new Error(`expected asked, got ${outcome?.outcome}`)
    const lines = outcome.written.decision.question.split('\n').slice(1)
    expect(lines).toEqual([
      'https://shop.example.at/p0 — HTTP 200, 0 ms',
      'https://shop.example.at/p1 — Fehler: PLUGIN_DISPATCH_TIMEOUT nach 0 ms',
      'https://shop.example.at/p2 — nicht geprüft: von der Netzwerk-Richtlinie abgelehnt (PLUGIN_CAPABILITY_DENIED)',
      'https://shop.example.at/p3 — HTTP 200, 0 ms',
      'https://shop.example.at/p4 — HTTP 200, 0 ms',
      `https://shop.example.at/p5 — nicht geprüft: über dem Limit von ${SITE_CHECK_MAX_CHECKS} Prüfungen pro Nachricht`,
      `https://shop.example.at/p6 — nicht geprüft: über dem Limit von ${SITE_CHECK_MAX_CHECKS} Prüfungen pro Nachricht`,
      '3 weitere URL(s) wurden von Core nicht übermittelt (Limit).',
    ])
  })

  it('writes nothing and fetches nothing for a message that names no configured site', async () => {
    const storage = fakeStorage()
    const network = fakeFetch({})
    const outcome = await runSiteCheck(inputOf(['https://news.example.net/letter']), {
      storage: storage.port,
      tenantId: TENANT,
      settings,
      fetch: network.fetch,
    })
    expect(outcome?.outcome).toBe('no_configured_site')
    expect(network.targets).toEqual([])
    expect(storage.transactions).toEqual([])
  })

  it('does nothing when the fixed decision already exists (idempotent)', async () => {
    const id = `site-report:${MESSAGE}`
    const storage = fakeStorage([
      {
        decision_id: id,
        revision: 1,
        record: { id, title: 'Website-Meldung: x', status: 'proposed' },
      },
    ])
    const network = fakeFetch({ 'https://shop.example.at/cart': 200 })
    const outcome = await runSiteCheck(inputOf(['https://shop.example.at/cart']), {
      storage: storage.port,
      tenantId: TENANT,
      settings,
      fetch: network.fetch,
    })
    expect(outcome).toEqual({ outcome: 'exists', decision_id: id })
    expect(network.targets).toEqual([])
    expect(storage.transactions).toEqual([])
  })

  it('refuses input that is not the email event, and ignores malformed site entries', async () => {
    const ports = { storage: fakeStorage().port, tenantId: TENANT, fetch: fakeFetch({}).fetch }
    expect(
      await runSiteCheck(
        { event: { type: 'core.task.created.v1', data: {} } },
        { ...ports, settings }
      )
    ).toBeNull()
    const outcome = await runSiteCheck(inputOf(['https://1.2.3.4/']), {
      ...ports,
      settings: { sites: ['1.2.3.4', 'not a host', 42] },
    })
    expect(outcome?.outcome).toBe('no_configured_site')
  })
})
