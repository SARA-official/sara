import { AuthGuard } from '@/components/auth/AuthGuard'
import { ContactsReviewPage } from '@/features/contacts/review/ContactsReviewPage'

export const dynamic = 'force-dynamic'

export default function ContactsReviewRoute() {
  return (
    <AuthGuard>
      <ContactsReviewPage />
    </AuthGuard>
  )
}
