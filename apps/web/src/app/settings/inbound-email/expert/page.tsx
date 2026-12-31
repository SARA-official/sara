import { InboundEmailExpertPanel } from '@/components/settings/inbound-email/InboundEmailExpertPanel'
import { InboundEmailHeader } from '@/components/settings/inbound-email/InboundEmailHeader'

export default function InboundEmailExpertPage() {
  return (
    <InboundEmailHeader active="expert">
      <InboundEmailExpertPanel />
    </InboundEmailHeader>
  )
}
