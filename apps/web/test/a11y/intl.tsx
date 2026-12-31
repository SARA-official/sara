/**
 * Accessibility-suite wrapper that supplies the next-intl context.
 *
 * WHY THIS EXISTS
 *   `useTranslations` throws without a `NextIntlClientProvider`. React then recovers by rendering
 *   the subtree on the client, the landmark never mounts, and the suite reports
 *   "Unable to find an accessible element with the role ..." — a violation that is really an
 *   infrastructure error, pointing at the wrong thing. The author of the failing test sees a
 *   missing landmark and looks for a missing `aria-label`.
 *
 * THE INCIDENT
 *   Measured 2026-09-21: `web-a11y` had failed on `dev` on six consecutive scheduled runs, every
 *   day since 2026-09-16. Cause: #1055 (`10438db0c`) added
 *   `design-system/layout/AppFrame/NavigationResizer.tsx`, which calls
 *   `useTranslations('navigation')` four levels below what these suites render. Three suites died
 *   — `AppShell.a11y`, `AppFrame.a11y` and `app/design-system/page.a11y` — and none of them
 *   mentions translations. A component deep in the tree acquired a context dependency; nothing in
 *   the tests changed.
 *
 * WHY A PROVIDER AND NOT A MOCK
 *   A global `vi.mock('next-intl')` in `test/setup-a11y.ts` was tried first and MEASURED: it fixed
 *   these three and broke **21** other suites under `src/features/**`, which render real
 *   catalogues through a real provider and assert on the resulting text. Replacing
 *   `useTranslations` with a key-returning stub turned their assertions into
 *   "status.running start.reason.workforceRunning". The established pattern in this repository is
 *   a real provider over a verbatim catalogue fragment — see
 *   `src/features/start/panes/day/__tests__/render.tsx` — and this follows it.
 *
 * The fragment below is a verbatim copy of the shipped `messages/en/navigation.json` keys that
 * `NavigationResizer` reads. Copying rather than importing keeps the suite from passing on a
 * catalogue that no longer contains the key the component asks for.
 */

import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'

export const navigationMessagesEn = {
  controls: {
    resizeNavigation: 'Resize navigation (double-click to reset)',
    resizeNavigationShort: 'Resize',
    resizeNavigationReset: '(Double-click to reset)',
  },
} as const

/**
 * Use as React Testing Library's `wrapper` option:
 *
 *     render(<AppShell>…</AppShell>, { wrapper: A11yIntlProvider })
 */
export function A11yIntlProvider({ children }: { children: ReactNode }) {
  return (
    <NextIntlClientProvider
      locale="en"
      timeZone="UTC"
      messages={{ navigation: navigationMessagesEn }}
    >
      {children}
    </NextIntlClientProvider>
  )
}
