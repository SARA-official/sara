import { cleanup, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, expect, it } from 'vitest'
import de from '../../../messages/de/settings.json'
import en from '../../../messages/en/settings.json'
import type { SettingsReleaseMetadata } from '@/lib/release-metadata.server'
import { SettingsReleaseFooter } from './SettingsReleaseFooter'

const hot = '0a708aa6bbaa8f63cd4a1adb9f5ad9592a15fa96', stable = 'cc91370d6f28c291d14dfcd50644357e94a25ae4', worker = '11c36db94cf8032cef459cfb69bffd8222c25133'
const at = '2026-12-29T17:53:16.351Z', noon = '2026-12-29T12:31:50.126Z', night = '2026-12-28T23:50:48.000Z'
const today: SettingsReleaseMetadata = { number: '20261229.185316', status: 'drift', performance: 'NB', expiresAt: null, environment: 'hot',
  release: { commit: hot, number: '20261229.185316', releasedAt: at }, observedAt: '2026-12-29T18:02:04.175Z', stale: false, problems: ['separate'],
  stands: [...(['web', 'core', 'chat'] as const).map((part) => ({ environment: 'hot' as const, part, commit: hot, at })),
    { environment: 'stable', part: 'web', commit: stable, at: noon, older: true }, { environment: 'stable', part: 'core', commit: stable, at: noon, older: true }, { environment: 'stable', part: 'chat', commit: worker, at: night, older: true },
    { environment: 'both', part: 'background', commit: worker, at: night, older: true }, { environment: 'both', part: 'proactive', commit: worker, at: night, older: true },
    { environment: 'both', part: 'database', version: '20261229143000', at: '2026-12-29T15:51:50Z' }] }
const show = (change: Partial<SettingsReleaseMetadata> = {}, locale: 'de' | 'en' = 'de') => render(
  <NextIntlClientProvider locale={locale} messages={{ settings: locale === 'de' ? de : en }} timeZone="Europe/Vienna">
    <SettingsReleaseFooter metadata={{ ...today, ...change }} className="" />
  </NextIntlClientProvider>)
afterEach(cleanup)

it('says what runs another version and marks exactly these lines', () => {
  const { container } = show()
  expect(screen.getByText('Demo-Version 20261229.185316')).toBeInTheDocument()
  expect(within(screen.getByRole('status')).getAllByText(/./).map((line) => line.textContent)).toEqual([
    'Stable Core läuft auf einem älteren Stand (cc91370d6f).',
    'Stable Chat-Worker, Hintergrund-Worker und Proactive laufen auf einem älteren Stand (11c36db94c).',
  ])
  expect(container.querySelectorAll('[data-deviates]')).toHaveLength(4)
  const stableWeb = container.querySelector('[data-release-environment="stable"] [data-release-part="web"]')
  expect(stableWeb).toHaveTextContent('· eigener Bau')
  expect(stableWeb).not.toHaveAttribute('data-deviates')
  expect(container.querySelector('[data-release-environment="hot"] [data-deviates]')).toBeNull()
  expect(screen.getByText('Hot · beantwortet deinen Chat')).toBeInTheDocument()
  expect(container.querySelector('[data-release-part="background"]')).toHaveTextContent('29.12.26, 00:50')
  expect(container.innerHTML).not.toContain('sara-core')
})

it('says that the chat is fine when only the Web of Stable is another build, and what does not run', () => {
  const shared = today.stands.filter(({ environment, part }) => environment !== 'both' && part !== 'chat')
    .map((stand) => (stand.environment === 'stable' && stand.part === 'core' ? { ...stand, commit: hot, at } : stand))
  show({ status: 'aligned', performance: 'PASS', problems: [], stands: shared })
  expect(screen.getByRole('status')).toHaveTextContent(/^Beide Demos beantworten den Chat mit demselben Backend\.Performance geprüft und bestanden\.$/)
  cleanup()
  show({ status: 'aligned', performance: 'NB', problems: ['online'], stands: [...shared, { environment: 'both', part: 'proactive', commit: null, at: null }] })
  expect(screen.getByRole('status')).toHaveTextContent(/^Läuft nicht oder ist nicht lesbar: Proactive\.Core, Warteschlange oder Datenbank meldet eine Störung\.Beide Demos/)
})

it('names one part in the singular, and the date of an old receipt instead of a difference', () => {
  show({ stands: today.stands.filter(({ part }) => part === 'background') }, 'en')
  expect(screen.getByRole('status')).toHaveTextContent('Background worker runs an older version (11c36db94c).')
  cleanup()
  const { container } = show({ stale: true })
  expect(screen.getByRole('status')).toHaveTextContent('Die Angaben sind vom 29.12.26, 19:02. Seitdem kam kein neuer Beleg.')
  expect(container.querySelector('[data-deviates]')).toBeNull()
})
