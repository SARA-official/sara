'use client'

import { useTranslations } from 'next-intl'

import { PluginDirectory } from '@/components/plugins/PluginDirectory'
import { SettingsPageFrame } from '@/components/settings/shared/SettingsPageFrame'

/** Canonical workspace owner for the visible plugin catalog and installation lifecycle. */
export default function WorkspacePluginsPage() {
  const t = useTranslations('settings.plugins.page')
  return (
    <SettingsPageFrame title={t('title')} description={t('description')}>
      <PluginDirectory />
    </SettingsPageFrame>
  )
}
