'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { Button, Dialog, DialogContent, DialogTrigger, PanelCard } from '@/design-system'

import {
  iosWay,
  isIos,
  isMacSafari,
  isStandalone,
  runInstallPrompt,
  useInstallPrompt,
  useOnClient,
  wasInstalled,
} from './install-device'
import styles from './PWAInstallPrompt.module.css'

/** The lasting way to the same explanation, on every device. */
export function InstallSettingsCard() {
  const t = useTranslations('common.pwa')
  const onClient = useOnClient()
  const prompt = useInstallPrompt()
  const [open, setOpen] = useState(false)
  // A browser that offers the installation knows better than a flag kept from before.
  const installed = onClient && (isStandalone() || (!prompt && wasInstalled()))
  const way = !onClient ? 'none' : prompt ? 'prompt' : isIos() ? (iosWay() ?? 'none') : isMacSafari() ? 'mac' : 'none'

  return (
    <PanelCard
      size="lg"
      icon="action.download"
      title={t('title')}
      description={installed ? t('installed') : t('about')}
    >
      {installed ? null : (
        <div className={styles.actions}>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button size="sm" variant="secondary">
                {t('show')}
              </Button>
            </DialogTrigger>
            <DialogContent title={t('title')} description={t('about')} closeLabel={t('close')}>
              {way === 'prompt' ? (
                <div className={styles.actions}>
                  <Button size="sm" onClick={() => void runInstallPrompt().then(() => setOpen(false))}>
                    {t('install')}
                  </Button>
                </div>
              ) : (
                <p>{t(`way.${way}`)}</p>
              )}
            </DialogContent>
          </Dialog>
        </div>
      )}
    </PanelCard>
  )
}
