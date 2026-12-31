'use client'

import { RecordFilesSection } from '@/components/dam/RecordFilesSection'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import dynamic from 'next/dynamic'
import { useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import type { ObjectWikiPage } from '@sara/contracts'
import {
  Alert,
  Button,
  Sheet,
  SheetContent,
  StateNotice,
  Tabs,
  TabsContent,
  WorkspaceLayout,
} from '@/design-system'
import { useActivityDestination } from '@/lib/activity/destination'
import { useQueryClient } from '@tanstack/react-query'
import { useAuth } from '@/lib/supabase/auth-context'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import {
  ContactsScopeChangedError,
  invalidateContactsV2,
  prefetchContactsV2Overview,
  useContactsV2Detail,
} from '@/lib/queries/contacts'
import { ContactsV2HttpError } from '@/lib/api/contacts'
import { getObjectWikiPage, type GetObjectWikiPageInput } from '@/lib/api/object-wiki'
import {
  CONTACT_TABS,
  contactTabHref,
  readContactTab,
  safeContactsReturn,
} from '../model/url-state'
import { ContactHeader } from '../detail/ContactHeader'
import { initialsOf, LoadingRows } from '../detail/DetailBlocks'
import { ContactTabs } from '../detail/ContactTabs'
import { ContactBusinessRelationship } from '../detail/dossier/ContactBusinessRelationship'
import { ContactNotFound } from '../shared/ContactNotFound'
import { MergedAwayNotice, MergedIntoNotice } from '../shared/MergedContactNotice'
import styles from '../detail/detail.module.css'
import shared from '../shared/contacts.module.css'

function ContactTabLoading() {
  const t = useTranslations('crm.contactsV2')
  return <LoadingRows label={t('loading')} />
}

const ContactDossier = dynamic(
  () => import('../detail/dossier/ContactDossier').then((module) => module.ContactDossier),
  { loading: ContactTabLoading }
)
const ContactOverview = dynamic(
  () => import('../detail/overview/ContactOverview').then((module) => module.ContactOverview),
  { loading: ContactTabLoading }
)
const ContactCommunicationTab = dynamic(
  () =>
    import('../detail/communication/ContactCommunicationTab').then(
      (module) => module.ContactCommunicationTab
    ),
  { loading: ContactTabLoading }
)
const ContactDataTab = dynamic(
  () => import('../detail/data/ContactDataTab').then((module) => module.ContactDataTab),
  { loading: ContactTabLoading }
)
const ContactRelationships = dynamic(
  () =>
    import('../detail/relationships/ContactRelationships').then(
      (module) => module.ContactRelationships
    ),
  { loading: ContactTabLoading }
)
const ContactEditor = dynamic(
  () => import('../editors/ContactEditor').then((module) => module.ContactEditor),
  { loading: () => null }
)
const AvatarEditor = dynamic(
  () => import('../editors/AvatarEditor').then((module) => module.AvatarEditor),
  { loading: () => null }
)

function subscribeWorkspace(change: () => void) {
  window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, change)
  window.addEventListener('storage', change)
  return () => {
    window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, change)
    window.removeEventListener('storage', change)
  }
}

export function ContactScreen({
  id,
  initialPrincipalId,
  initialTenantId,
  initialDossierPage,
}: {
  id: string
  initialPrincipalId?: string
  initialTenantId?: string
  initialDossierPage?: ObjectWikiPage | null
}) {
  const t = useTranslations('crm.contactsV2')
  const td = useTranslations('crm.contactsV2.detail3')
  const router = useRouter()
  const queryClient = useQueryClient()
  const searchParams = useSearchParams()
  const language = useLocale() === 'de' ? 'de' : 'en'
  const pageRef = useRef<HTMLDivElement>(null)
  const { user, loading: authLoading } = useAuth()
  const effectiveUserId = user?.id ?? (authLoading ? initialPrincipalId : undefined)
  const effectiveInitialTenantId =
    effectiveUserId === initialPrincipalId ? initialTenantId : undefined
  const activeTenantId = useSyncExternalStore(
    subscribeWorkspace,
    () =>
      effectiveUserId
        ? (getActiveWorkspaceId(effectiveUserId) ?? effectiveInitialTenantId ?? null)
        : null,
    () => effectiveInitialTenantId ?? null
  )
  const identity = useMemo(
    () => (effectiveUserId ? { userId: effectiveUserId, activeTenantId } : null),
    [activeTenantId, effectiveUserId]
  )
  const { probe, read } = useContactsV2Detail(identity, id)
  const [editing, setEditing] = useState(false)
  const [pictureOpen, setPictureOpen] = useState(false)
  const scopeChanged =
    probe.error instanceof ContactsScopeChangedError ||
    read.error instanceof ContactsScopeChangedError
  const permissionDenied =
    (probe.error instanceof ContactsV2HttpError && probe.error.status === 403) ||
    (read.error instanceof ContactsV2HttpError && read.error.status === 403)
  const response = scopeChanged || permissionDenied ? null : (read.data ?? probe.data)
  const detail = response?.data?.id.toLowerCase() === id.toLowerCase() ? response.data : null
  const tab = useMemo(
    () => readContactTab(new URLSearchParams(searchParams.toString())),
    [searchParams]
  )
  const dossierPrefetch = useRef<{
    key: string
    claimed: boolean
    promise: ReturnType<typeof getObjectWikiPage>
  } | null>(null)
  const dossierPrefetchKey = identity
    ? `${identity.userId}|${identity.activeTenantId ?? ''}|${id}|${language}`
    : null
  const scopedInitialDossierPage =
    effectiveUserId === initialPrincipalId && activeTenantId === initialTenantId
      ? initialDossierPage
      : null
  const seededDossierMatches = Boolean(
    scopedInitialDossierPage?.language === language &&
    scopedInitialDossierPage.subject.object_type === 'contact' &&
    scopedInitialDossierPage.subject.object_id.toLowerCase() === id.toLowerCase()
  )
  if (
    dossierPrefetchKey &&
    dossierPrefetch.current?.key !== dossierPrefetchKey &&
    scopedInitialDossierPage?.language === language &&
    scopedInitialDossierPage.subject.object_type === 'contact' &&
    scopedInitialDossierPage.subject.object_id.toLowerCase() === id.toLowerCase()
  ) {
    dossierPrefetch.current = {
      key: dossierPrefetchKey,
      claimed: false,
      promise: Promise.resolve(scopedInitialDossierPage),
    }
  }

  // The active content read begins beside the contact detail read. The tab consumes this exact
  // promise once it mounts; nothing is shared between users, workspaces, contacts, or languages.
  useEffect(() => {
    if (!identity) return
    if (tab === 'overview') {
      void prefetchContactsV2Overview(queryClient, identity, id)
      return
    }
    if (tab !== 'dossier' || !dossierPrefetchKey) return
    if (dossierPrefetch.current?.key === dossierPrefetchKey) return
    const promise = getObjectWikiPage({ objectType: 'contact', objectId: id, language })
    // A prefetched failure is still delivered to the dossier. This handler only prevents an
    // unhandled-rejection report if the contact detail itself fails and the tab never mounts.
    void promise.catch(() => undefined)
    dossierPrefetch.current = { key: dossierPrefetchKey, claimed: false, promise }
  }, [dossierPrefetchKey, id, identity, language, queryClient, tab])

  const loadDossier = useCallback(
    (input: GetObjectWikiPageInput) => {
      const expected = identity
        ? `${identity.userId}|${identity.activeTenantId ?? ''}|${input.objectId}|${input.language ?? ''}`
        : null
      const prefetched = dossierPrefetch.current
      if (expected && prefetched?.key === expected && !prefetched.claimed) {
        prefetched.claimed = true
        return prefetched.promise
      }
      return getObjectWikiPage(input)
    },
    [identity]
  )
  const returnHref = safeContactsReturn(searchParams.get('return'))
  // Core answers 404 for a contact that does not exist here (never did, deleted permanently, or
  // outside this workspace): that is the not-found state, not a failed read to retry.
  const notFound =
    (probe.error instanceof ContactsV2HttpError && probe.error.status === 404) ||
    (read.error instanceof ContactsV2HttpError && read.error.status === 404)
  const failed = Boolean((probe.error || read.error) && !permissionDenied && !notFound)
  const stale = Boolean((probe.error || read.error) && response && !scopeChanged)
  const forbidden = permissionDenied || response?.availability.state === 'forbidden'
  const canRenderDossier = Boolean(
    tab === 'dossier' &&
    identity &&
    seededDossierMatches &&
    !scopeChanged &&
    !forbidden &&
    !notFound
  )
  const dossierContactId = detail?.id ?? scopedInitialDossierPage?.subject.object_id ?? id
  const dossierFirstName =
    detail?.first_name || detail?.display_name || scopedInitialDossierPage?.subject.display_name
  // A merged-away record is history: it is read-only and leads to the contact it became.
  const mergedInto = detail?.merged_into ?? null
  const canWrite = Boolean(
    detail && detail.lifecycle.state === 'active' && detail.capability.write && !mergedInto
  )
  const mergedFrom = searchParams.get('mergedFrom')
  const mergedTarget = mergedInto && mergedInto.state !== 'missing' ? mergedInto.id : null
  useEffect(() => {
    if (!mergedTarget) return
    const next = new URLSearchParams(searchParams.toString())
    next.set('mergedFrom', id)
    router.replace(`/contacts/${encodeURIComponent(mergedTarget)}?${next}`, { scroll: false })
  }, [id, mergedTarget, router, searchParams])
  useActivityDestination(
    detail
      ? {
          objectType: 'contact',
          objectId: detail.id,
          objectTitle: detail.display_name,
          canonicalHref: `/contacts/${encodeURIComponent(detail.id)}`,
          surface: 'contacts',
        }
      : null
  )

  const reread = () => {
    void probe.refetch()
    if (probe.data) void read.refetch()
  }

  const selectTab = (next: string) => {
    router.push(
      contactTabHref(id, next as typeof tab, new URLSearchParams(searchParams.toString())),
      { scroll: false }
    )
    // A new tab starts at its top, below the sticky head, as in the design.
    const owner = pageRef.current?.closest('[data-sara-scroll-owner]')
    if (owner) owner.scrollTop = 0
  }

  if (notFound && !detail)
    return (
      <WorkspaceLayout scrollRegionLabel={t('detailRegion')}>
        <ContactNotFound returnHref={returnHref} />
      </WorkspaceLayout>
    )

  if (mergedInto && mergedInto.state !== 'missing' && detail)
    return (
      <WorkspaceLayout scrollRegionLabel={t('detailRegion')}>
        <div className={`${styles.page} ${styles.container}`}>
          <div className={styles.body}>
            <MergedAwayNotice detail={detail} />
          </div>
        </div>
      </WorkspaceLayout>
    )

  return (
    <WorkspaceLayout scrollRegionLabel={t('detailRegion')}>
      <Tabs size="xs" value={tab} onValueChange={selectTab}>
        <div ref={pageRef} className={`${styles.page} ${styles.container}`}>
          <div className={styles.head}>
            {response && detail ? (
              <ContactHeader
                read={response}
                returnHref={returnHref}
                identity={identity}
                onEdit={canWrite ? () => setEditing(true) : undefined}
                onChangePicture={canWrite ? () => setPictureOpen(true) : undefined}
                onChanged={reread}
              />
            ) : null}
            <ContactTabs />
          </div>
          <div className={styles.body}>
            {mergedFrom && detail ? (
              <MergedIntoNotice
                fromId={mergedFrom}
                currentId={detail.id}
                identity={identity}
                onDismiss={() => {
                  const next = new URLSearchParams(searchParams.toString())
                  next.delete('mergedFrom')
                  router.replace(`/contacts/${encodeURIComponent(id)}?${next}`, { scroll: false })
                }}
              />
            ) : null}
            {mergedInto?.state === 'missing' && detail ? (
              <MergedAwayNotice detail={detail} />
            ) : null}
            {failed ? (
              <Alert tone="warning" density="compact" role="alert">
                <div className={shared.noticeRow}>
                  <span>{stale ? t('refreshError') : t('readError')}</span>
                  <Button variant="neutral" size="sm" onClick={reread}>
                    {t('retry')}
                  </Button>
                </div>
              </Alert>
            ) : null}
            {forbidden ? (
              <StateNotice kind="forbidden" message={t('forbidden')} />
            ) : !response && !canRenderDossier ? (
              failed ? null : (
                <LoadingRows label={t('loading')} />
              )
            ) : response && !detail ? (
              <StateNotice kind="partial" message={t('unknown')} />
            ) : (
              <>
                {CONTACT_TABS.map((key) => (
                  <TabsContent key={key} value={key} className={styles.panel}>
                    {key === 'dossier' && tab === 'dossier' && (detail || canRenderDossier) ? (
                      <>
                        {detail && response ? (
                          <ContactBusinessRelationship
                            key={`${detail.id}:${response.scope.tenant_id}:${response.scope.principal_id}`}
                            contactId={detail.id}
                            scope={response.scope}
                          />
                        ) : null}
                        <ContactDossier
                          key={dossierPrefetchKey}
                          contactId={dossierContactId}
                          firstName={dossierFirstName}
                          initialPage={scopedInitialDossierPage}
                          loadPage={loadDossier}
                        />
                      </>
                    ) : null}
                    {key === 'overview' && tab === 'overview' && detail ? (
                      <>
                        <ContactOverview contact={detail} identity={identity} />
                        <RecordFilesSection
                          entityType="contact"
                          entityId={detail.id}
                          className="mt-6"
                        />
                      </>
                    ) : null}
                    {key === 'communication' && tab === 'communication' && response ? (
                      <ContactCommunicationTab read={response} identity={identity} />
                    ) : null}
                    {key === 'relationships' && tab === 'relationships' && response ? (
                      <ContactRelationships read={response} />
                    ) : null}
                    {key === 'data' && tab === 'data' && detail && response ? (
                      <ContactDataTab
                        read={response}
                        onEdit={canWrite ? () => setEditing(true) : undefined}
                        onChangePicture={canWrite ? () => setPictureOpen(true) : undefined}
                        onChanged={reread}
                        dossierHref={contactTabHref(
                          detail.id,
                          'dossier',
                          new URLSearchParams(searchParams.toString())
                        )}
                      />
                    ) : null}
                  </TabsContent>
                ))}
                {detail && response ? (
                  <p className={styles.footer}>
                    {td('recordState', { version: detail.record_version })} ·{' '}
                    {t(`quality.${response.coverage.quality}`)} ·{' '}
                    {t(`freshness.${stale ? 'stale' : response.freshness.state}`)}
                  </p>
                ) : null}
              </>
            )}
          </div>
        </div>
      </Tabs>

      {detail && response ? (
        <Sheet open={editing} onOpenChange={setEditing}>
          <SheetContent title={td('edit')} closeLabel={t('close')} side="right">
            {editing ? (
              <ContactEditor
                detail={detail}
                onStale={reread}
                onCancel={() => setEditing(false)}
                onSaved={(saved) => {
                  setEditing(false)
                  void invalidateContactsV2(queryClient, response, 'identity', [saved.id])
                  reread()
                }}
              />
            ) : null}
          </SheetContent>
        </Sheet>
      ) : null}
      {detail ? (
        <Sheet open={pictureOpen} onOpenChange={setPictureOpen}>
          <SheetContent title={td('changePicture')} closeLabel={t('close')} side="right">
            {pictureOpen ? (
              <AvatarEditor
                key={detail.id}
                contactId={detail.id}
                displayName={detail.display_name}
                initials={initialsOf(detail)}
                avatarUrl={detail.avatar_url}
                canWrite={canWrite}
                onChanged={async () => {
                  // The picture is shown in the list and in every relationship row as well.
                  if (response)
                    await invalidateContactsV2(queryClient, response, 'identity', [detail.id])
                  reread()
                }}
              />
            ) : null}
          </SheetContent>
        </Sheet>
      ) : null}
    </WorkspaceLayout>
  )
}
