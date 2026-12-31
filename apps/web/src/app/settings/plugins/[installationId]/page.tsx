import { PluginInstallationDetail } from '@/components/plugins/PluginInstallationDetail'

/** PLG-L03: one installed plugin's page, reached from Settings -> Plugins. */
export default async function PluginInstallationPage({
  params,
}: {
  params: Promise<{ installationId: string }>
}) {
  const { installationId } = await params
  return <PluginInstallationDetail installationId={installationId} />
}
