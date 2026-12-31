import { ProjectsPage as ProjectsPageContent } from '@/components/projects/ProjectsPage'
import { AuthGuard } from '@/components/auth/AuthGuard'
import type { Project } from '@/components/projects/ProjectsTable'
import {
  getCoreApiBaseUrl,
  getServerAuthHeaders,
  resolveDefaultTenantId,
} from '@/lib/server-core-api'

// Force dynamic rendering for this page
export const dynamic = 'force-dynamic'

// Transform API project to component Project type
function transformProject(apiProject: any): Project {
  return {
    id: apiProject.id,
    tenant_id: apiProject.tenant_id || '',
    name: apiProject.name,
    description: apiProject.description || null,
    status: apiProject.status || 'planning',
    start_date: apiProject.start_date || null,
    target_end_date: apiProject.target_end_date || null,
    actual_end_date: apiProject.actual_end_date || null,
    created_at: apiProject.created_at ? new Date(apiProject.created_at) : new Date(),
    updated_at: apiProject.updated_at ? new Date(apiProject.updated_at) : new Date(),
    deleted_at: null,
  }
}

// Fetch projects from backend API with the request-scoped auth context.
async function getProjects(): Promise<Project[]> {
  try {
    const baseUrl = getCoreApiBaseUrl()
    const authHeaders = await getServerAuthHeaders()
    const tenantId = await resolveDefaultTenantId(baseUrl, authHeaders)
    if (!tenantId) return []

    console.log(`[Projects Page] Using tenant: ${tenantId}`)

    // Now fetch projects for this tenant
    const response = await fetch(`${baseUrl}/api/projects?tenant_id=${tenantId}`, {
      headers: authHeaders,
      cache: 'no-store',
    })

    if (!response.ok) {
      console.error('Failed to fetch projects:', response.status)
      return []
    }

    const data = await response.json()
    return (data.projects || data || []).map(transformProject)
  } catch (error) {
    console.error('Error fetching projects:', error)
    return []
  }
}

export default async function ProjectsPage() {
  // Fetch all data
  const projects = await getProjects()

  return (
    <AuthGuard>
      <ProjectsPageContent data={projects} />
    </AuthGuard>
  )
}
