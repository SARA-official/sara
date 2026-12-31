import { InboundEmailHeader } from '@/components/settings/inbound-email/InboundEmailHeader'
import { InboundEmailRulesPanel } from '@/components/settings/inbound-email/InboundEmailRulesPanel'

/**
 * Rules — the controls the user may change (spec §2, §6).
 *
 * Thin route: it composes the shared header and the panel and holds no logic. Loading, saving,
 * simulating and every state live in the panel, which is where they can be tested.
 */
export default function InboundEmailRulesPage() {
  return (
    <InboundEmailHeader active="rules">
      <InboundEmailRulesPanel />
    </InboundEmailHeader>
  )
}
