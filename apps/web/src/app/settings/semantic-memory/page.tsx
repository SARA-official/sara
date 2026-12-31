import { getTranslations } from 'next-intl/server'
import { SettingsPageFrame } from '@/components/settings/shared/SettingsPageFrame'
import { SemanticMemoryScopePanel } from '@/components/settings/semantic-memory/SemanticMemoryScopePanel'
import { ContactAutoCreationSettingsPanel } from '@/components/settings/semantic-memory/ContactAutoCreationSettingsPanel'

export default async function SemanticMemorySettingsPage() {
  const t = await getTranslations('settings.semanticMemoryPresentation')
  return (
    <SettingsPageFrame title={t('title')} description={t('intro')}>
      <SemanticMemoryScopePanel />
      <ContactAutoCreationSettingsPanel />
    </SettingsPageFrame>
  )
}
