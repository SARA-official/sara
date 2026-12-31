import { redirect } from 'next/navigation'

// Former profile URL. The compatibility alias redirects first; this covers any request that
// reaches the route itself.
export default function MyProfileRedirect() {
  redirect('/settings/profile')
}
