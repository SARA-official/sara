import { AgentSubprocessDetail } from '@/components/admin/AgentSubprocessDetail'

export default async function AdminSubprocessDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  return <AgentSubprocessDetail subprocessId={id} />
}
