'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button, Sheet, SheetContent, Skeleton, StateNotice } from '@/design-system'
import { useNarrowViewport } from '@/design-system/utilities'
import { ContactsV2HttpError } from '@/lib/api/contacts'
import type { ContactsAuthIdentity } from '@/lib/queries/contacts'
import { ContactsScopeChangedError, useContactsV2Overview } from '@/lib/queries/contacts'
import { CountValue } from '../detail/DetailBlocks'
import { MailWindow } from '../shared/MailWindow'
import styles from './contacts-list.module.css'

interface Props {
  id: string
  identity: ContactsAuthIdentity | null
  returnHref: string
  onClose: () => void
}

/** The same three section names the overview tab prints; an unknown one keeps Core's word. */
function sectionLabel(t: (key: string) => string, section: string): string {
  if (section === 'proposals' || section === 'tasks' || section === 'drafts')
    return t(`overview.${section}`)
  return section
}

export function ContactPeek({ id, identity, returnHref, onClose }: Props) {
  const phone = useNarrowViewport()
  const t = useTranslations('crm.contactsV2')
  const { probe, read } = useContactsV2Overview(identity, id)
  const scopeChanged =
    probe.error instanceof ContactsScopeChangedError ||
    read.error instanceof ContactsScopeChangedError
  const forbidden =
    (probe.error instanceof ContactsV2HttpError && probe.error.status === 403) ||
    (read.error instanceof ContactsV2HttpError && read.error.status === 403)
  const response = scopeChanged || forbidden ? null : (read.data ?? probe.data)
  const overview = response?.data
  const mailCoverage = response?.coverage.mail
  const failed = Boolean((probe.error || read.error) && !forbidden && !scopeChanged)
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <SheetContent
        title={t('slots.quickPeek')}
        closeLabel={t('close')}
        side="right"
        onCloseAutoFocus={(event) => {
          // The hover action unmounts on blur. The touch menu and profile link stay in the row.
          const triggers = Array.from(
            document.querySelectorAll<HTMLButtonElement>('[data-peek-contact-id]')
          ).filter((button) => button.dataset.peekContactId === id)
          const trigger = triggers.find((button) => button.getClientRects().length > 0) ??
            triggers[0]?.closest('[data-contact-id]')?.querySelector<HTMLAnchorElement>('a[href]') ?? triggers[0]
          if (trigger) {
            event.preventDefault()
            trigger.focus()
          }
        }}
      >
        <aside className={styles.peek} aria-label={t('slots.quickPeek')}>
          <div className={styles.peekHeader}>
            <div>
              <div className={styles.peekTitle}>
                {overview?.contact_id === id ? t('contact') : t('slots.quickPeek')}
              </div>
              <div className={styles.facetMeta}>
                {response ? t(`quality.${response.coverage.quality}`) : null}
              </div>
            </div>
            {!phone ? (
              <Button variant="ghost" size="sm" onClick={onClose}>
                {t('close')}
              </Button>
            ) : null}
          </div>
          {failed ? (
            <StateNotice
              kind="error"
              message={t('readError')}
              action={{
                label: t('retry'),
                onAction: () => {
                  void probe.refetch()
                  if (probe.data) void read.refetch()
                },
              }}
            />
          ) : null}
          {forbidden ? <StateNotice kind="forbidden" message={t('forbidden')} /> : null}
          {scopeChanged ? <StateNotice kind="error" message={t('scopeChanged')} /> : null}
          {!response && !failed && !forbidden && !scopeChanged ? (
            <div className={styles.skeletons} role="status" aria-label={t('loading')}>
              <Skeleton size="sm" />
              <Skeleton size="lg" />
              <Skeleton size="lg" />
            </div>
          ) : null}
          {overview ? (
            <>
              <dl className={styles.peekList}>
                <dt>{t('peek.summary')}</dt>
                <dd>{overview.summary ?? t('unknown')}</dd>
                <dt>{t('peek.traffic')}</dt>
                <dd>
                  {overview.traffic.inbound.relation === 'unknown'
                    ? t('countUnknown')
                    : overview.traffic.inbound.value}{' '}
                  /{' '}
                  {overview.traffic.outbound.relation === 'unknown'
                    ? t('countUnknown')
                    : overview.traffic.outbound.value}
                  {/* The two numbers are mail: the period they hold for stands with them. */}
                  {mailCoverage ? (
                    <>
                      {' · '}
                      <MailWindow mail={mailCoverage} form="claim" />
                    </>
                  ) : null}
                </dd>
              </dl>
              <div className={styles.peekSection}>
                <strong>{t('peek.attention')}</strong>
                <ul className={styles.peekItems}>
                  {overview.attention_items.map((item) => (
                    <li key={item.id}>{item.code}</li>
                  ))}
                </ul>
              </div>
              <div className={styles.peekSection}>
                <strong>{t('peek.recent')}</strong>
                {/*
                  Every section with its own count, and the newest few of the first one. The peek
                  used to show one section's first four items and nothing else -- a cut with no
                  number beside it, so a reader could not tell whether four was all there was.
                */}
                <ul className={styles.peekItems}>
                  {overview.previews.map((preview, index) => (
                    <li key={preview.section}>
                      {sectionLabel(t, preview.section)} <CountValue count={preview.count} />
                      {index === 0 && preview.items.length ? (
                        <ul className={styles.peekPreviewItems}>
                          {preview.items.slice(0, 4).map((item) => (
                            <li key={item.id}>{item.title}</li>
                          ))}
                        </ul>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
              <Button asChild variant="neutral">
                <Link
                  href={`/contacts/${encodeURIComponent(id)}?return=${encodeURIComponent(returnHref)}`}
                >
                  {t('peek.openProfile')}
                </Link>
              </Button>
            </>
          ) : null}
        </aside>
      </SheetContent>
    </Sheet>
  )
}
