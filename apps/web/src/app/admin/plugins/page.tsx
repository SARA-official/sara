import { redirect } from 'next/navigation'

/** Plugins are tenant-scoped, so Workspace Settings remains their only UI owner. */
export default function PlatformPluginsPage() {
  redirect('/settings/plugins')
}
