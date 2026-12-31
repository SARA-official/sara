import { redirect } from 'next/navigation'

/**
 * This settings path used to re-export the operator Email Gate console. Its canonical home is now
 * the inbound email rating surface, which is what a mailbox owner arriving from settings is
 * looking for. The operator console keeps its own route under operations.
 *
 * The proxy also resolves this path through the compatibility route registry; this redirect is
 * the in-app fallback for navigations that never reach it.
 *
 * Route literals for compatibility sources are deliberately absent from this comment: a guard
 * test scans navigation sources for them, and a quoted alias source here would read as a live
 * link to a deprecated path.
 */
export default function EmailGateSettingsPage() {
  redirect('/settings/inbound-email')
}
