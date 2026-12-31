'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'

import { Button, PanelCard, toast } from '@/design-system'
import { welcomeContinueHref } from '@/features/onboarding/entry-routing'
import { useWelcomeReminder } from '@/features/onboarding/use-welcome-reminder'

import styles from './SetupCard.module.css'

/** The way back into the setup while steps are open. It can be hidden; the settings keep the link. */
export function SetupCard() {
  const t = useTranslations('today.setup')
  const { reminder, flow, dismiss } = useWelcomeReminder()
  if (!reminder) return null

  return (
    <PanelCard
      size="lg"
      className={styles.card}
      data-today-section="setup"
      icon={reminder === 'mailbox' ? 'navigation.email' : 'navigation.settings'}
      title={t(`${flow}.${reminder}.title`)}
      description={t(`${flow}.${reminder}.description`)}
      actions={
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="action.close"
          aria-label={t('dismiss')}
          onClick={() => void dismiss().catch(() => toast.error({ title: t('dismissFailed') }))}
        />
      }
    >
      <div>
        <Button asChild size="sm" variant="secondary">
          <Link href={welcomeContinueHref('/today')}>{t(`${flow}.${reminder}.action`)}</Link>
        </Button>
      </div>
    </PanelCard>
  )
}
