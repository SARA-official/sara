import { redirect } from 'next/navigation'

// The profile moved into Settings. The compatibility alias redirects first; this covers any
// request that reaches the route itself.
export default function AccountProfileRedirect() {
  redirect('/settings/profile')
}
