/**
 * Employee Detail Page Route
 *
 * Server-side page that fetches agent data and renders EmployeeDetailPage
 */

import { notFound } from 'next/navigation'
import EmployeeDetailPage from '@/components/employees/EmployeeDetailPage'
import { getCoreApiBaseUrl, getServerAuthHeaders } from '@/lib/server-core-api'

interface PageProps {
  params: Promise<{ id: string }>
  searchParams?: Promise<{ tab?: string }>
}

export default async function Page({ params, searchParams }: PageProps) {
  const { id } = await params
  const query = (await searchParams) || {}
  const initialTab = typeof query.tab === 'string' ? query.tab : null
  const coreBaseUrl = getCoreApiBaseUrl()
  const authHeaders = await getServerAuthHeaders()

  // Fetch agent data
  try {
    const res = await fetch(`${coreBaseUrl}/api/employees/${encodeURIComponent(id)}`, {
      headers: authHeaders,
      cache: 'no-store',
    })

    if (!res.ok) {
      notFound()
    }

    const agent = await res.json()

    return <EmployeeDetailPage agent={agent} initialTab={initialTab} />
  } catch (error) {
    console.error('Error fetching agent:', error)
    notFound()
  }
}

// Generate metadata for the page
export async function generateMetadata({ params }: PageProps) {
  const { id } = await params
  const coreBaseUrl = getCoreApiBaseUrl()
  const authHeaders = await getServerAuthHeaders()

  try {
    const res = await fetch(`${coreBaseUrl}/api/employees/${encodeURIComponent(id)}`, {
      headers: authHeaders,
      cache: 'no-store',
    })

    if (res.ok) {
      const agent = await res.json()
      return {
        title: `${agent.name} - Employee Details`,
        description: `View details for AI employee ${agent.name}`,
      }
    }
  } catch (error) {
    console.error('Error fetching agent metadata:', error)
  }

  return {
    title: 'Employee Details',
    description: 'View AI employee details',
  }
}
