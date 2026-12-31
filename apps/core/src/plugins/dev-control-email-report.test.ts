import { CoreEventTriggerInputV1Schema } from '@sara/plugin-contracts'
import { describe, expect, it, vi } from 'vitest'

// The default composition loads the validated env; the hook under test does not.
vi.mock('./default-invocation-service', () => ({ createDefaultInvocationService: vi.fn() }))

import {
  DevControlEmailReportHook,
  EMAIL_SITE_REPORT_MAX_URLS,
  extractReportedUrls,
  type DevControlEmailReportDependencies,
  type UpsertedEmailMessage,
} from './dev-control-email-report'

/**
 * PLG-L04 S1: which upserted messages reach dev-control, and what of them leaves Core. The upsert
 * and the real plugin run are proven in `dev-control-email-report.integration.test.ts`.
 */
const TENANT = '11111111-1111-4111-8111-111111111111'
const INSTALLATION = '33333333-3333-4333-8333-333333333333'
const MESSAGE = '22222222-2222-4222-8222-222222222222'

const message = (overrides: Partial<UpsertedEmailMessage> = {}): UpsertedEmailMessage => ({
  tenantId: TENANT,
  emailMessageId: MESSAGE,
  inserted: true,
  direction: 'inbound',
  deleted: false,
  receivedAt: new Date('2026-09-29T09:58:00.000Z'),
  bodyText: 'Hallo, https://shop.example.at/cart zeigt einen Fehler. Gruss, fixture419@example.invalid',
  bodyHtml: null,
  ...overrides,
})

const completed = {
  outcome: { status: 'completed', completion: { attemptState: 'succeeded', error: null } },
}

const hookWith = (state: string | null = 'active') => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const invoke = vi.fn(async (_input: any) => completed)
  const dependencies: DevControlEmailReportDependencies = {
    resolveInstallation: async () =>
      state === null ? null : { installationId: INSTALLATION, state },
    invocations: { invoke } as unknown as DevControlEmailReportDependencies['invocations'],
    log: { info: () => undefined, warn: () => undefined },
  }
  return { hook: new DevControlEmailReportHook(dependencies), invoke }
}

describe('dev-control email site report hook (PLG-L04)', () => {
  it('invokes site.check as core_event with only the message id, receipt time and URLs', async () => {
    const { hook, invoke } = hookWith()
    const secretSubject = 'Betreff-GEHEIM'
    const outcome = await hook.handle(
      message({
        bodyHtml: `<p>${secretSubject}</p><a href="https://www.example.com/de?x=1&amp;y=2">hier</a>`,
      })
    )
    expect(outcome).toBe('invoked')
    expect(invoke).toHaveBeenCalledTimes(1)
    const call = invoke.mock.calls[0]![0]
    expect(call).toMatchObject({
      tenantId: TENANT,
      installationId: INSTALLATION,
      handler: 'site.check',
      invocationType: 'core_event',
      actor: { type: 'system', id: 'core.email-site-report' },
    })
    expect(CoreEventTriggerInputV1Schema.safeParse(call.input).success).toBe(true)
    expect(call.input.event.data).toEqual({
      email_message_id: MESSAGE,
      received_at: '2026-09-29T09:58:00.000Z',
      urls: ['https://shop.example.at/cart', 'https://www.example.com/de?x=1&y=2'],
      urls_omitted: 0,
    })
    // No sender, subject or body anywhere in what leaves Core.
    const serialized = JSON.stringify(call)
    for (const secret of ['fixture419@example.invalid', 'firma.at', 'Hallo', 'Fehler', secretSubject]) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('invokes nothing for an update, an outbound or a deleted message, or a message without URLs', async () => {
    const { hook, invoke } = hookWith()
    expect(await hook.handle(message({ inserted: false }))).toBe('not_eligible')
    expect(await hook.handle(message({ direction: 'outbound' }))).toBe('not_eligible')
    expect(await hook.handle(message({ deleted: true }))).toBe('not_eligible')
    expect(await hook.handle(message({ bodyText: 'Bitte um Rueckruf.', bodyHtml: null }))).toBe(
      'no_urls'
    )
    expect(invoke).not.toHaveBeenCalled()
  })

  it('invokes nothing when dev-control is not installed or not active', async () => {
    for (const state of [null, 'disabled']) {
      const { hook, invoke } = hookWith(state)
      expect(await hook.handle(message())).toBe('not_installed')
      expect(invoke).not.toHaveBeenCalled()
    }
  })

  it('never throws into the sync and runs queued messages one at a time', async () => {
    const order: string[] = []
    let active = 0
    const invoke = vi.fn(
      async (input: { input: { event: { data: { email_message_id: string } } } }) => {
        active += 1
        expect(active).toBe(1)
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push(input.input.event.data.email_message_id)
        active -= 1
        if (order.length === 1) throw new Error('boom')
        return completed
      }
    )
    const warn = vi.fn()
    const hook = new DevControlEmailReportHook({
      resolveInstallation: async () => ({ installationId: INSTALLATION, state: 'active' }),
      invocations: { invoke } as unknown as DevControlEmailReportDependencies['invocations'],
      log: { info: () => undefined, warn },
    })
    expect(() => hook.notify(message({ emailMessageId: 'm-1' }))).not.toThrow()
    hook.notify(message({ emailMessageId: 'm-2' }))
    await vi.waitFor(() => expect(order).toEqual(['m-1', 'm-2']))
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ email_message_id: 'm-1' }),
      'site.check was not run'
    )
  })

  it('extracts http(s) URLs and bare hosts, skips mail domains and file names, and counts the rest', () => {
    expect(
      extractReportedUrls(
        'Seite www.example.com/kontakt geht nicht (siehe https://shop.example.at/a). ' +
          'Mail an info@example.org, Anhang bild001.png',
        '<div>Link: <a href="https://shop.example.at/b">shop.example.at/b</a></div>'
      )
    ).toEqual({
      urls: [
        'https://shop.example.at/a',
        'www.example.com/kontakt',
        'https://shop.example.at/b',
        'shop.example.at/b',
      ],
      omitted: 0,
    })
    const many = Array.from(
      { length: EMAIL_SITE_REPORT_MAX_URLS + 3 },
      (_, i) => `https://a.example.com/${i}`
    )
    expect(extractReportedUrls(many.join(' '), null)).toEqual({
      urls: many.slice(0, EMAIL_SITE_REPORT_MAX_URLS),
      omitted: 3,
    })
  })
})
