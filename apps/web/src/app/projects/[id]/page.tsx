import { notFound } from 'next/navigation'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { ProjectDetail } from '@/components/projects/ProjectDetail'
import { getCoreApiBaseUrl, getServerAuthHeaders } from '@/lib/server-core-api'

// Force dynamic rendering
export const dynamic = 'force-dynamic'

async function getProject(id: string) {
  try {
    const baseUrl = getCoreApiBaseUrl()
    const authHeaders = await getServerAuthHeaders()

    const response = await fetch(`${baseUrl}/api/projects/${id}`, {
      headers: authHeaders,
      cache: 'no-store',
    })

    if (!response.ok) {
      return null
    }

    return await response.json()
  } catch (error) {
    console.error('Error fetching project:', error)
    return null
  }
}

export default async function ProjectDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const project = await getProject(id)

  if (!project) {
    notFound()
  }

  return (
    <AuthGuard>
      <ProjectDetail project={project} />
    </AuthGuard>
  )
}
