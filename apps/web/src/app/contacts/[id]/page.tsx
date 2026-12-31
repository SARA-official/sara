import { Suspense } from 'react'
import {
  OBJECT_WIKI_PAGE_SCHEMA,
  ContactsV2CommunicationResponseSchema,
  ContactsV2DetailsResponseSchema,
  ContactsV2OverviewResponseSchema,
  type ObjectWikiPage,
  type ObjectWikiPageResponse,
  type WikiLanguage,
} from '@sara/contracts'
import { dehydrate, QueryClient } from '@tanstack/react-query'
import { getLocale, getMessages, getTimeZone } from 'next-intl/server'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { readContactTab } from '@/features/contacts/model/url-state'
import { ContactScreen } from '@/features/contacts/screens/ContactScreen'
import { ContactPrefetchBoundary } from '@/features/contacts/screens/ContactPrefetchBoundary'
import { readActiveWorkspaceCookie } from '@/lib/active-workspace'
import { getCoreApiBaseUrl, getServerAuthHeaders } from '@/lib/server-core-api'
import {
  runWithRequestDeadline,
  type RequestDeadlineContext,
} from '@/lib/api/request-deadline'
import {
  contactOverviewMessagesQuery,
  contactsV2DetailProbeKey,
  contactsV2OverviewProbeKey,
} from '@/lib/queries/contacts/read-keys'
import type { ContactOverviewMessagesRead } from '@/lib/queries/contacts'
import { RouteIntlProvider } from '@/i18n/IntlErrorHandlingProvider'
import {
  CONTACT_DETAIL_MESSAGE_PATHS,
  pickMessagePaths,
  prepareClientCatalog,
} from '@/i18n/client-catalog'
import { formats } from '@/i18n/formats'
import { loadMessages } from '@/i18n/load-messages'

interface PageProps {
  params: Promise<{ id: string }>
  searchParams: Promise<{ tab?: string | string[] }>
}

type ContactRead =
  | ReturnType<typeof ContactsV2DetailsResponseSchema.parse>
  | ReturnType<typeof ContactsV2OverviewResponseSchema.parse>

async function readContact<T extends ContactRead>(
  path: string,
  schema: { parse(value: unknown): T },
  headers: Record<string, string>,
  deadline: RequestDeadlineContext
): Promise<T | null> {
  try {
    const response = await fetch(`${getCoreApiBaseUrl()}${path}`, {
      headers: { ...headers, 'X-Contacts-Contract': 'sara.contacts.v2' },
      cache: 'no-store',
      signal: deadline.signal,
    })
    if (!response.ok) return null
    return schema.parse(await deadline.guard(response.json()))
  } catch {
    // This is an opportunistic first paint. The canonical client read still owns the error state.
    return null
  }
}

function contactServerScope(headers: Record<string, string>) {
  const workspaceCandidate = readActiveWorkspaceCookie(headers.cookie ?? '')
  const scopedHeaders = workspaceCandidate
    ? { ...headers, 'X-SARA-Tenant-ID': workspaceCandidate.tenantId }
    : headers
  return { workspaceCandidate, scopedHeaders }
}

/** Use the existing Core read to confirm the caller's current mailbox scope for this visit. */
async function readOverviewMessages(
  id: string,
  auth: Promise<Record<string, string>>
): ContactOverviewMessagesRead['result'] {
  try {
    return await runWithRequestDeadline(
      { timeoutMessage: 'Contact communication timed out.' },
      async (deadline) => {
        const headers = await deadline.guard(auth)
        if (!headers.authorization) return { status: 401 }
        const { scopedHeaders } = contactServerScope(headers)
        const { section, perspective, limit } = contactOverviewMessagesQuery
        const query = new URLSearchParams({ section, perspective, limit: String(limit) })
        const response = await fetch(
          `${getCoreApiBaseUrl()}/api/contacts/${encodeURIComponent(id)}/communication?${query}`,
          {
            headers: { ...scopedHeaders, 'X-Contacts-Contract': 'sara.contacts.v2' },
            cache: 'no-store',
            signal: deadline.signal,
          }
        )
        if (!response.ok) return { status: response.status }
        const read = ContactsV2CommunicationResponseSchema.parse(await deadline.guard(response.json()))
        if (read.scope.perspective !== perspective) return { status: 403 }
        if (read.data && read.data.page_info.mode !== 'cursor') return { status: 502 }
        return {
          read: {
            ...read,
            scope: { ...read.scope, perspective },
            data: read.data && {
              ...read.data,
              page_info: { ...read.data.page_info, mode: 'cursor' as const },
            },
          },
        }
      }
    )
  } catch {
    return { status: 503 }
  }
}

async function readDossier(
  id: string,
  language: WikiLanguage,
  headers: Record<string, string>,
  deadline: RequestDeadlineContext
): Promise<ObjectWikiPage | null> {
  try {
    const response = await fetch(
      `${getCoreApiBaseUrl()}/api/knowledge/wiki/contact/${encodeURIComponent(id)}?language=${language}`,
      { headers, cache: 'no-store', signal: deadline.signal }
    )
    const body = (await deadline.guard(response.json())) as ObjectWikiPageResponse
    if (!response.ok || body.status !== 'ok' || body.page.schema !== OBJECT_WIKI_PAGE_SCHEMA)
      return null
    if (
      body.page.language !== language ||
      body.page.subject.object_type !== 'contact' ||
      body.page.subject.object_id.toLowerCase() !== id.toLowerCase()
    )
      return null
    return body.page
  } catch {
    return null
  }
}

/**
 * Detail and overview intentionally have different permission revisions and mailbox scopes: the
 * detail is tenant-role scoped, while overview includes the caller's authorised mailboxes. Only
 * their shared authenticated identity may be compared across these two route contracts.
 */
function sameHydrationIdentity(
  left: ContactRead,
  right: ContactRead
): boolean {
  return (
    left.scope.principal_id === right.scope.principal_id &&
    left.scope.tenant_id === right.scope.tenant_id &&
    left.scope.workspace_id === right.scope.workspace_id &&
    left.scope.perspective === right.scope.perspective
  )
}

async function contactPrefetchState(
  id: string,
  language: WikiLanguage,
  includeDossier: boolean,
  auth: Promise<Record<string, string>>
) {
  try {
    return await runWithRequestDeadline(
      { timeoutMessage: 'Contact prefetch timed out.' },
      async (deadline) => {
        const authHeaders = await deadline.guard(auth)
        if (!authHeaders.authorization) return undefined
        const { workspaceCandidate, scopedHeaders } = contactServerScope(authHeaders)

        const encodedId = encodeURIComponent(id)
        const [detailResult, overviewResult, dossierResult] = await Promise.allSettled([
          includeDossier
            ? Promise.resolve(null)
            : readContact(
                `/api/contacts/${encodedId}/details`,
                ContactsV2DetailsResponseSchema,
                scopedHeaders,
                deadline
              ),
          readContact(
            `/api/contacts/${encodedId}/overview`,
            ContactsV2OverviewResponseSchema,
            scopedHeaders,
            deadline
          ),
          includeDossier ? readDossier(id, language, scopedHeaders, deadline) : Promise.resolve(null),
        ])
        const detail = detailResult.status === 'fulfilled' ? detailResult.value : null
        const overview = overviewResult.status === 'fulfilled' ? overviewResult.value : null
        const dossier = dossierResult.status === 'fulfilled' ? dossierResult.value : null
        const anchor = detail ?? overview
        if (!anchor) return undefined

        const queryClient = new QueryClient()
        const { principal_id: userId, tenant_id: tenantId } = anchor.scope
        const serverVerified = Boolean(
          workspaceCandidate &&
            workspaceCandidate.userId === userId &&
            workspaceCandidate.tenantId === tenantId
        )
        if (detail && sameHydrationIdentity(anchor, detail)) {
          queryClient.setQueryData(contactsV2DetailProbeKey(userId, tenantId, id), detail)
        }
        if (overview && sameHydrationIdentity(anchor, overview)) {
          queryClient.setQueryData(contactsV2OverviewProbeKey(userId, tenantId, id), overview)
        }
        return {
          state: dehydrate(queryClient),
          scope: { principalId: userId, tenantId },
          dossier,
          serverVerified,
        }
      }
    )
  } catch {
    return undefined
  }
}

export default async function ContactDetailPage({ params, searchParams }: PageProps) {
  const [{ id }, query, locale, timeZone, messages] = await Promise.all([
    params, searchParams, getLocale(), getTimeZone(), getMessages(),
  ])
  const tabValue = Array.isArray(query.tab) ? query.tab[0] : query.tab
  const tab = readContactTab(new URLSearchParams(tabValue ? { tab: tabValue } : undefined))
  const auth = getServerAuthHeaders()
  // The heading can render while this visit's mailbox-scope read streams to the overview.
  const overviewMessages = tab === 'overview'
    ? { contactId: id, navigationId: crypto.randomUUID(), result: readOverviewMessages(id, auth) }
    : undefined
  const [prefetchedState, english] = await Promise.all([
    contactPrefetchState(id, locale === 'de' ? 'de' : 'en', tab === 'dossier', auth),
    locale === 'en' ? messages : loadMessages('en', CONTACT_DETAIL_MESSAGE_PATHS),
  ])
  // Keep the shared contacts catalog stable across list and detail. Only the detail leaf needs
  // dossier and file copy, so entering it does not replace the list's translation provider.
  const catalog = prepareClientCatalog(
    pickMessagePaths(messages, CONTACT_DETAIL_MESSAGE_PATHS),
    pickMessagePaths(english, CONTACT_DETAIL_MESSAGE_PATHS)
  )
  const content = prefetchedState ? (
    <ContactPrefetchBoundary id={id} {...prefetchedState} overviewMessages={overviewMessages} />
  ) : (
    <ContactScreen id={id} />
  )
  const detail = <Suspense fallback={null}>{content}</Suspense>
  return (
    <RouteIntlProvider locale={locale} timeZone={timeZone} formats={formats} {...catalog}>
      {prefetchedState?.serverVerified ? detail : <AuthGuard>{detail}</AuthGuard>}
    </RouteIntlProvider>
  )
}

export function generateMetadata() {
  return { title: 'SARA Contacts' }
}
