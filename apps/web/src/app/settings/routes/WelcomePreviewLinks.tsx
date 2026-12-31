import Link from 'next/link'
import { getTranslations } from 'next-intl/server'
import { Button } from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import { canOpenWelcomePreview } from '@/features/onboarding/welcome-preview-access'

import styles from './routes.module.css'

export async function WelcomePreviewLinks() {
  if (!(await canOpenWelcomePreview())) return null
  const t = await getTranslations('settings.routesPage.welcomePreview')

  return (
    <SettingsGroup padded titleId="welcome-preview-title" title={t('title')}>
      <div className={styles.links}>
        <Button asChild variant="neutral" size="sm">
          <Link href="/welcome?preview=saas">{t('saas')}</Link>
        </Button>
        <Button asChild variant="neutral" size="sm">
          <Link href="/welcome?preview=foss">{t('foss')}</Link>
        </Button>
        <Button asChild variant="neutral" size="sm">
          <Link href="/welcome?preview=saas&scripted=1">{t('saasScripted')}</Link>
        </Button>
        <Button asChild variant="neutral" size="sm">
          <Link href="/welcome?preview=foss&scripted=1">{t('fossScripted')}</Link>
        </Button>
      </div>
    </SettingsGroup>
  )
}
