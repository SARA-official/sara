import { cache } from 'react'
import { notFound } from 'next/navigation'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { ActivityDestinationBoundary } from '@/components/activity/ActivityDestinationBoundary'
import { CompanyWorkspace } from '@/components/companies/detail/CompanyWorkspace'
import { getCoreApiBaseUrl, getServerAuthHeaders } from '@/lib/server-core-api'
import { withReadRetry, type ReadRetryEnvironment } from '@/lib/api/read-retry'
import { getAtomicContextPageCapabilities } from '@/lib/atomic-context-capabilities.server'

interface PageProps {
  params: Promise<{
    id: string
  }>
}

/** Server Components do not use the browser-installed fetch wrapper. Keep their API reads on the
 * same central transient-read policy so a short Core restart does not turn this route into a 500.
 */
function serverApiReadFetch(baseUrl: string): typeof fetch {
  const apiOrigin = new URL(baseUrl).origin
  const environment: ReadRetryEnvironment = {
    now: () => Date.now(),
    wait: (milliseconds, signal) => new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? Object.assign(new Error('Read aborted'), { name: 'AbortError' }))
        return
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, milliseconds)
      const onAbort = () => {
        clearTimeout(timer)
        reject(signal?.reason ?? Object.assign(new Error('Read aborted'), { name: 'AbortError' }))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    }),
    whenUsable: async () => undefined,
    isApiRead: (input, init) => {
      const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
      const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') return false
      try {
        const url = new URL(request?.url ?? String(input), baseUrl)
        return url.origin === apiOrigin && url.pathname.startsWith('/api/')
      } catch {
        return false
      }
    },
  }
  return withReadRetry(fetch, environment)
}

const companyRouteRequest = cache(async () => {
  const baseUrl = getCoreApiBaseUrl()
  const headers = await getServerAuthHeaders()
  const readFetch = serverApiReadFetch(baseUrl)
  return (path: string) => readFetch(`${baseUrl}${path}`, { headers, cache: 'no-store' })
})

// React shares the authenticated snapshot with generateMetadata within this request.
const getCompanyDetails = cache(async (id: string) => {
  const read = await companyRouteRequest()
  const response = await read(`/api/companies/${encodeURIComponent(id)}/details`)

  if (!response.ok) {
    if (response.status === 404) return null
    throw new Error(`Company details could not be loaded (${response.status}).`)
  }

  const details = await response.json()
  if (!details.company) return null
  const tenantId = details.company.tenant_id
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new Error('The authenticated workspace could not be resolved.')
  }

  return {
    ...details,
    company: {
      ...details.company,
      website: details.company.website ?? details.company.domain ?? null,
    },
    tenantId,
  }
})

interface ContactOption {
  id: string
  first_name: string
  last_name: string
  email?: string | null
}

async function getContactOptions(): Promise<ContactOption[]> {
  const read = await companyRouteRequest()
  const response = await read('/api/contacts-enhanced/filter-options?limit=50')
  if (!response.ok) return []

  const data = (await response.json()) as { contacts?: ContactOption[] }
  return (data.contacts ?? []).map(({ id, first_name, last_name, email }) => ({
    id,
    first_name,
    last_name,
    email,
  }))
}

export default async function CompanyDetailPage({ params }: PageProps) {
  const { id } = await params
  // Core independently authorizes both reads. Start the picker read alongside the detail
  // snapshot, while keeping the detail's own not-found and authorization errors authoritative.
  const [detailResult, optionsResult] = await Promise.allSettled([
    getCompanyDetails(id),
    getContactOptions(),
  ])
  if (detailResult.status === 'rejected') throw detailResult.reason
  const data = detailResult.value
  if (!data) notFound()
  if (optionsResult.status === 'rejected') throw optionsResult.reason

  const { company, tenantId } = data

  return (
    <AuthGuard>
      <ActivityDestinationBoundary
        destination={{
          objectType: 'company',
          objectId: company.id,
          objectTitle: company.name,
          canonicalHref: `/companies/${encodeURIComponent(company.id)}`,
          surface: 'companies',
        }}
      />
      <CompanyWorkspace
        company={company}
        profile={data.profile}
        tenantId={tenantId}
        contacts={data.people || []}
        contactOptions={optionsResult.value}
        projects={data.projects || []}
        tasks={data.tasks}
        canonicalPlan={data.canonical_plan}
        wikiEnabled={getAtomicContextPageCapabilities().wikiPanel}
      />
    </AuthGuard>
  )
}

export async function generateMetadata({ params }: PageProps) {
  const { id } = await params

  try {
    const data = await getCompanyDetails(id)
    if (!data) return { title: 'Company Not Found' }
    const { company } = data
    return {
      title: `${company.name} - SARA Companies`,
      description: `View details and contacts for ${company.name}`,
    }
  } catch {
    return { title: 'Company Not Found' }
  }
}
