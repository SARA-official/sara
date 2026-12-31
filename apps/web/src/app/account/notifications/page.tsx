import { redirect } from 'next/navigation'

// This page moved into Settings. The compatibility alias redirects first; this covers any request
// that reaches the route itself.
export default function AccountNotificationsRedirect() {
  redirect('/settings/notifications')
}
