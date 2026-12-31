import { redirect } from 'next/navigation'

/**
 * Legacy Team roster route.
 *
 * DS-M05 deduplicated /ai-employees and /employees into one canonical route.
 * Every field and action this page exposed — department, user overrides, hat
 * overlay, seed standard team, avatar upload, the capabilities JSON editor, and
 * the tool-catalog picker — now lives on /employees and /employees/[id], and its
 * workspace-admin gate was ported to EmployeesWorkspaceGate.
 *
 * Kept as a redirect rather than deleted so existing links and bookmarks resolve.
 */
export default function LegacyAIEmployeesPage() {
  redirect('/employees')
}
