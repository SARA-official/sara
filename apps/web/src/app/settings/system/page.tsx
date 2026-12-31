import { redirect } from 'next/navigation'

/** One-hop compatibility owner; platform controls are writable only at /admin/runtime. */
export default function LegacySystemSettingsPage(): never {
  redirect('/admin/runtime')
}
