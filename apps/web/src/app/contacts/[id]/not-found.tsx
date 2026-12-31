import { ContactNotFound } from '@/features/contacts/shared/ContactNotFound'

/** The route's not-found boundary; the detail screen renders the same state for a Core 404. */
export default function NotFound() {
  return <ContactNotFound />
}
