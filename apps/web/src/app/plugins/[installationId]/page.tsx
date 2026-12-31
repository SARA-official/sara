import { PluginAppView } from '@/components/plugins/PluginAppView'

/** An installed plugin's own page, opened from its main-navigation entry. */
export default async function PluginAppPage({
  params,
}: {
  params: Promise<{ installationId: string }>
}) {
  const { installationId } = await params
  return (
    <div className="mx-auto w-full max-w-6xl p-4 sm:p-6">
      <PluginAppView installationId={installationId} />
    </div>
  )
}
