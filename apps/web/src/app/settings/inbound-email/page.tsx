import { MailIndexSettingsPanel } from '@/components/settings/inbound-email/MailIndexSettingsPanel'
import { AuthorityDeliverySettingsPanel } from '@/components/settings/inbound-email/AuthorityDeliverySettingsPanel'
import { InboundEmailClassificationPanel } from '@/components/settings/inbound-email/InboundEmailClassificationPanel'
import { InboundEmailHeader } from '@/components/settings/inbound-email/InboundEmailHeader'
import { InboundEmailOverviewPanel } from '@/components/settings/inbound-email/InboundEmailOverviewPanel'

/**
 * Canonical inbound email overview (spec §2). Thin route: it composes the shared frame and the panels
 * and holds no logic of its own.
 */
export default function InboundEmailOverviewPage() {
  return (
    <InboundEmailHeader active="overview">
      <AuthorityDeliverySettingsPanel />
      <MailIndexSettingsPanel />
      <InboundEmailOverviewPanel />
      <InboundEmailClassificationPanel />
    </InboundEmailHeader>
  )
}
