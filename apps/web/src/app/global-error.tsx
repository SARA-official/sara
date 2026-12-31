'use client'

import { useEffect, useLayoutEffect, useState } from 'react'
import { createTranslator } from 'next-intl'

import { StateNotice } from '@/design-system'
import { APPEARANCE_BOOTSTRAP_SCRIPT } from '@/design-system/providers/appearance-bootstrap-script'
import { DEFAULT_UI_LOCALE, normalizeBrowserLocale, type UiLocale } from '@/i18n/config'
import { readLocaleCookie } from '@/lib/locale-cookie'

import de from '../../messages/de/common.json'
import en from '../../messages/en/common.json'

import '../assets/fonts/fonts.css'
import './globals.css'
import '../design-system/tokens/index.css'
import styles from '@/components/layout/route-state.module.css'

const MESSAGES: Record<UiLocale, { common: typeof en }> = { de: { common: de }, en: { common: en } }

/**
 * The last boundary: the root layout itself failed, so there is no provider, no shell and no theme.
 * It brings its own document, reads the language from the cookie and asks for a new document on retry.
 */
export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  const [locale, setLocale] = useState<UiLocale>(DEFAULT_UI_LOCALE)
  useEffect(() => {
    setLocale(readLocaleCookie() ?? normalizeBrowserLocale(navigator.language) ?? DEFAULT_UI_LOCALE)
  }, [])
  // React replaced the document element, and with it the saved theme. A script React inserts does
  // not run, so the bootstrap is appended by hand.
  useLayoutEffect(() => {
    const script = document.createElement('script')
    script.textContent = APPEARANCE_BOOTSTRAP_SCRIPT
    document.head.append(script)
    script.remove()
  }, [])
  const t = createTranslator({ locale, messages: MESSAGES[locale], namespace: 'common.routeState' })

  return (
    <html lang={locale} suppressHydrationWarning>
      <body>
        <main className={styles.page}>
          <StateNotice
            kind="error"
            message={t('error')}
            action={{ label: t('retry'), onAction: () => window.location.reload() }}
            traceId={error.digest}
            supportLabel={t('reference')}
          />
        </main>
      </body>
    </html>
  )
}
