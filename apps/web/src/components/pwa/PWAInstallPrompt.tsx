'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Button, PanelCard } from '@/design-system'
import { useWelcomeReminder } from '@/features/onboarding/use-welcome-reminder'
import { useAuth } from '@/lib/supabase/auth-context'

import {
  dialogOpen,
  dropOffer,
  iosWay,
  isIos,
  isPhoneOrTablet,
  isStandalone,
  keepOffer,
  markInstalled,
  markLater,
  noteShown,
  runInstallPrompt,
  saidLater,
  shownAlreadyWithoutStorage,
  storedOffer,
  useInstallPrompt,
  useOnClient,
  wasInstalled,
} from './install-device'
import { signInId, type InstallWay } from './install-offer'
import styles from './PWAInstallPrompt.module.css'

/**
 * The offer to set SARA up as an app, once per sign-in, at the top of Today. Nothing jumps: what is
 * shown is fixed when Today opens. Whatever is learnt afterwards is kept for the next opening, where
 * the card is there from the first paint (`serverOffer` on a full load).
 */
export function PWAInstallPrompt({ serverOffer = null }: { serverOffer?: InstallWay | null }) {
  const t = useTranslations('common.pwa')
  const onClient = useOnClient()
  const { session } = useAuth()
  const signIn = signInId(session?.access_token)
  const { access, settled, reminder } = useWelcomeReminder()
  const prompt = useInstallPrompt()

  /** `null`: not to be offered. `unknown`: still being read, or the browser has not offered yet. */
  function decide(): InstallWay | 'unknown' | null {
    if (!isPhoneOrTablet() || isStandalone() || wasInstalled()) return null
    if (signIn && saidLater(signIn)) return null
    if (access?.eligible && access.status !== 'completed' && access.status !== 'deferred') return null
    // The setup reminder comes first.
    if (reminder) return null
    const way = isIos() ? iosWay() : prompt ? 'prompt' : 'unknown'
    if (!way) return null
    return signIn && settled ? way : 'unknown'
  }

  const [shown, setShown] = useState<InstallWay | null>(() => {
    if (!onClient) return serverOffer
    const known = decide()
    if (known === null || shownAlreadyWithoutStorage() || dialogOpen()) return null
    if (known !== 'unknown') return known
    return signIn ? storedOffer(signIn) : null
  })

  const known = onClient ? decide() : 'unknown'
  useEffect(() => {
    if (isStandalone()) markInstalled()
    if (known === null) {
      dropOffer()
      setShown(null)
    } else if (known !== 'unknown' && signIn) {
      keepOffer(signIn, known)
    }
  }, [known, signIn])

  useEffect(() => {
    if (shown) noteShown()
  }, [shown])

  if (!shown) return null

  const later = () => {
    if (signIn) markLater(signIn)
    setShown(null)
  }

  return (
    <PanelCard
      size="lg"
      className={styles.card}
      data-today-section="install"
      icon="action.download"
      title={t('title')}
      description={t(`way.${shown}`)}
    >
      <div className={styles.actions}>
        {shown === 'prompt' ? (
          <Button
            size="sm"
            variant="primary"
            disabled={!prompt}
            onClick={() =>
              void runInstallPrompt().then((outcome) => {
                if (outcome === 'dismissed') later()
                if (outcome === 'accepted') setShown(null)
              })
            }
          >
            {t('install')}
          </Button>
        ) : null}
        <Button size="sm" variant={shown === 'prompt' ? 'ghost' : 'secondary'} onClick={later}>
          {t('later')}
        </Button>
      </div>
    </PanelCard>
  )
}
