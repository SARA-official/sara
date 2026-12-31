import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cleanup, render } from '@testing-library/react'
import { createTranslator, NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatAnsweredBy } from '@sara/contracts'
import { AnsweredByLine } from '../WorkTimeline'

const catalogues = Object.fromEntries(['de', 'en'].map(locale => [locale,
  JSON.parse(readFileSync(path.resolve(process.cwd(), `messages/${locale}/chat.json`), 'utf8'))]))
const normal: ChatAnsweredBy = { provider: 'deepseek', model: 'deepseek-flash', model_label: 'DeepSeek Flash',
  preset: null, prompt_id: 'prompt-418-copy', thinking_enabled: false, thinking_effort: null,
  thinking_budget: null, failed_over_from: null }
function show(locale: 'de' | 'en', value: ChatAnsweredBy | null, replacement = false) {
  return render(<NextIntlClientProvider locale={locale} messages={{ chat: catalogues[locale] }} timeZone="Europe/Vienna">
    <AnsweredByLine value={value} replacement={replacement} />
  </NextIntlClientProvider>)
}
afterEach(cleanup)

describe('fallback attribution wording', () => {
  for (const locale of ['de', 'en'] as const) {
    const t = createTranslator({ locale, messages: catalogues[locale], namespace: 'answerFooter' })
    const sentence = t('replacement', { replacement: 'Qwen Flash', chosen: 'DeepSeek Flash' })

    it.each([
      [402, 'PROVIDER_HTTP_ERROR', 'payment'], [401, 'PROVIDER_HTTP_ERROR', 'accessDenied'],
      [429, 'PROVIDER_HTTP_ERROR', 'rateLimited'], [503, 'PROVIDER_HTTP_ERROR', 'providerError'],
      [null, 'PROVIDER_STREAM_INTERRUPTED', 'streamInterrupted'],
      [null, 'route_bypassed_429_cooldown', 'rateLimitCooldown'],
      [null, 'PROVIDER_TRANSPORT_NOT_STARTED', 'unreachable'],
      [200, 'PROVIDER_CONTENT_INSPECTION', 'contentInspection'],
      [400, 'PROVIDER_CONTENT_INSPECTION', 'contentInspection'],
      [null, 'PROVIDER_CONTENT_INSPECTION', 'contentInspection'],
      [null, 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING', 'noKey'],
    ] as const)(`renders the recorded reason in ${locale} (%s/%s)`, (status, code, family) => {
      const fallback: ChatAnsweredBy = { ...normal, provider: 'qwen', model_label: 'Qwen Flash',
        failed_over_from: { model: 'DeepSeek Flash', model_id: 'deepseek-flash', provider: 'deepseek',
          reason: code, http_status: status } }
      const { container } = show(locale, fallback, true)
      const reason = t(`reasons.${family}`, { named: 'yes', provider: 'DeepSeek', status: status ?? '' })
      expect(container.textContent).toBe(`${sentence} ${reason}`)
      expect(container.textContent).not.toContain(code)
    })

    it(`keeps unknown reasons and missing providers distinct in ${locale}`, () => {
      const fallback: ChatAnsweredBy = { ...normal, provider: 'qwen', model_label: 'Qwen Flash',
        failed_over_from: { model: 'DeepSeek Flash', reason: 'OTHER' } }
      const unknown = show(locale, fallback, true)
      expect(unknown.container.textContent).toBe(sentence)
      const denied = show(locale, { ...fallback,
        failed_over_from: { model: 'DeepSeek Flash', reason: 'PROVIDER_HTTP_ERROR', http_status: 403 } }, true)
      const reason = t('reasons.accessDenied', { named: 'no', provider: '', status: 403 })
      expect(denied.container.textContent).toBe(`${sentence} ${reason}`)
      expect(denied.container.textContent).not.toContain(catalogues[locale].answeredBy.providerUnknown)
    })

    it(`keeps normal attribution unchanged and without a retry phrase in ${locale}`, () => {
      const { container } = show(locale, normal)
      const route = catalogues[locale].answeredBy.direct.replace('{provider}', 'DeepSeek')
      const expected = catalogues[locale].answeredBy.normal.replace('{model}', normal.model_label)
        .replace('{route}', route).replace('{thinking}', catalogues[locale].runDetails.thinkingOff)
      expect(container.textContent).toBe(expected)
    })

    it(`keeps unknown attribution factual without a retry phrase in ${locale}`, () => {
      const { container } = show(locale, null)
      expect(container.textContent).toBe(catalogues[locale].answeredBy.notRecorded)
    })
  }
})
