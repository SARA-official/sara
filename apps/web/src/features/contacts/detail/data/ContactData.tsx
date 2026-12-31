'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { ContactsV2HttpError, type ContactsV2DetailRead } from '@/lib/api/contacts'
import type { ContactRelationshipItem } from '@/lib/api/contacts-relations'
import { useContactsV2Favourite, type ContactsAuthIdentity } from '@/lib/queries/contacts'
import { sameRevision, useContactRelationships } from '@/lib/queries/contacts-relations'
import { privateAvatarUrl } from '../../editors/AvatarEditor'
import { DetailCard, TextAction } from '../DetailBlocks'
import { FactList, type FactRow } from './FactList'
import { ContactReachable } from './ContactReachable'
import { ContactSourceLinks } from './ContactSourceLinks'
import { LinkedNotes } from './LinkedNotes'
import { formatDate, internalHref } from './LinkedSection'
import { genderText, languageName } from './format'
import { Avatar, Badge, StateNotice } from '@/design-system'
import styles from '../detail.module.css'
import local from './data.module.css'

interface Props {
  read: ContactsV2DetailRead
  /** Opens the contact editor sheet owned by the screen; absent without write access. */
  onEdit?: () => void
  /** Opens the picture sheet owned by the screen; absent without write access. */
  onChangePicture?: () => void
  /** The personal favourite is read per signed-in user; `null` leaves it unknown. */
  identity: ContactsAuthIdentity | null
  relationshipsHref: string
  /** A channel or address write landed; the screen rereads the contact. */
  onChanged?: () => void
}

type Detail = NonNullable<ContactsV2DetailRead['data']>

/** A contact-record field: blank means the record carries no value, which is "not recorded". */
function recorded(value: string | null | undefined): string | null {
  return value?.trim() ? value : null
}

function When({ value }: { value: string }) {
  const locale = useLocale()
  return <time dateTime={value}>{formatDate(locale, value, true)}</time>
}

function Picture({ detail }: { detail: Detail }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const src = privateAvatarUrl(detail.avatar_url)
  if (src)
    return (
      <Avatar
        loading="lazy"
        src={src}
        name={detail.display_name}
        label={t('pictureAlt', { name: detail.display_name })}
      />
    )
  return (
    <span className={styles.muted}>
      {detail.avatar_url ? t('pictureHidden') : t('pictureNone')}
    </span>
  )
}

function IdentityCard({
  detail,
  onEdit,
  onChangePicture,
}: {
  detail: Detail
  onEdit?: () => void
  onChangePicture?: () => void
}) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const base = useTranslations('crm.contactsV2')
  const locale = useLocale()
  const canWrite = detail.lifecycle.state === 'active' && detail.capability.write
  const notRecorded = t('notRecorded')
  const notSet = base('header.formalityUnknown')
  const role = detail.primary_company?.role_title ?? recorded(detail.role)
  const company = detail.primary_company
  const companyHref = company ? internalHref(`/companies/${company.id}`) : null
  const addressForm =
    detail.formality === 'du'
      ? base('header.formalityDu')
      : detail.formality === 'Sie'
        ? base('header.formalitySie')
        : null
  const actions =
    canWrite && (onEdit || onChangePicture) ? (
      <span className={local.actions}>
        {onChangePicture ? (
          <TextAction onClick={onChangePicture}>{t('changePicture')}</TextAction>
        ) : null}
        {onEdit ? <TextAction onClick={onEdit}>{t('edit')}</TextAction> : null}
      </span>
    ) : null
  const rows: FactRow[] = [
    { label: t('picture'), value: <Picture detail={detail} /> },
    { label: t('displayName'), value: detail.display_name },
    { label: t('titleBefore'), value: recorded(detail.title_before), fallback: notRecorded },
    { label: t('firstName'), value: recorded(detail.first_name), fallback: notRecorded },
    { label: t('lastName'), value: recorded(detail.last_name), fallback: notRecorded },
    { label: t('titleAfter'), value: recorded(detail.title_after), fallback: notRecorded },
    { label: t('nickname'), value: recorded(detail.nickname), fallback: notRecorded },
    { label: t('role'), value: role, fallback: notRecorded },
    {
      label: t('company'),
      value: company ? (
        companyHref ? (
          <Link href={companyHref} className={local.link}>
            {company.name}
          </Link>
        ) : (
          company.name
        )
      ) : null,
      // `primary_company` absent means Core did not say; `null` means no current company link.
      fallback: company === undefined ? base('unknown') : notRecorded,
    },
    {
      label: t('language'),
      value: languageName(detail.preferred_language, locale),
      fallback: notSet,
    },
    // Never implied: an unset address form is "not set", not "Sie".
    { label: t('addressForm'), value: addressForm, fallback: notSet },
    { label: t('gender'), value: genderText(detail.gender, t), fallback: notRecorded },
    { label: t('created'), value: <When value={detail.created_at} /> },
    { label: t('changed'), value: <When value={detail.updated_at} /> },
  ]
  return (
    <DetailCard title={t('identity')} action={actions}>
      <FactList rows={rows} />
      {/* Core offers no write to a role that only reads; say so instead of hiding it silently. */}
      {detail.capability.reason_code === 'role_read_only' ? (
        <p className={local.status}>{t('readOnlyRole')}</p>
      ) : null}
    </DetailCard>
  )
}

type LinkKind = 'company' | 'initiative' | 'hat'
const KIND_SOURCES: Record<LinkKind, ContactRelationshipItem['source_system'][]> = {
  company: ['company'],
  initiative: ['initiative', 'project'],
  hat: ['hat'],
}

function RelationLinks({ items }: { items: ContactRelationshipItem[] }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  return (
    <span className={local.value}>
      {items.map((item, index) => {
        const href = internalHref(item.target_ref.href)
        const extra = [item.role, item.is_current === false ? t('former') : null]
          .filter(Boolean)
          .join(' · ')
        return (
          <span key={item.relation_id}>
            {index ? ', ' : null}
            {href ? (
              <Link href={href} className={local.link}>
                {item.target_name}
              </Link>
            ) : (
              item.target_name
            )}
            {extra ? <span className={local.marker}> ({extra})</span> : null}
          </span>
        )
      })}
    </span>
  )
}

function FilingCard({
  read,
  detail,
  identity,
  relationshipsHref,
}: {
  read: ContactsV2DetailRead
  detail: Detail
  identity: ContactsAuthIdentity | null
  relationshipsHref: string
}) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const base = useTranslations('crm.contactsV2')
  const tr = useTranslations('crm.contactsV2.relations2')
  const favourite = useContactsV2Favourite(identity, detail.id)
  const relations = useContactRelationships(read, detail.id, detail.capability.read)
  const all = relations.data?.pages ?? []
  const pages = sameRevision(all)
  const last = pages[pages.length - 1]
  const complete = Boolean(
    last && !last.next_cursor && last.coverage === 'complete' && pages.length === all.length
  )
  // Explicit, maintained links only; derived communication edges are not filing.
  const explicit = pages
    .flatMap((page) => page.items)
    .filter((item) => item.authority === 'explicit')
  const tagGroups = Object.entries(detail.tags).filter(([, values]) => values.length)

  const relationFallback: ReactNode = relations.error ? (
    relations.error instanceof ContactsV2HttpError &&
    (relations.error.status === 403 || relations.error.status === 401) ? (
      tr('forbidden')
    ) : (
      tr('loadFailed')
    )
  ) : !last ? (
    tr('loading')
  ) : complete ? (
    t('none')
  ) : (
    <Link href={relationshipsHref} className={local.link}>
      {t('seeRelationships')}
    </Link>
  )
  const relationRow = (kind: LinkKind, label: string): FactRow => {
    const items = explicit.filter((item) => KIND_SOURCES[kind].includes(item.source_system))
    return {
      key: kind,
      label,
      value: items.length ? <RelationLinks items={items} /> : null,
      fallback: relationFallback,
    }
  }

  const rows: FactRow[] = [
    {
      key: 'labels',
      label: t('labels'),
      value: detail.labels.length ? (
        <ul className={local.pills}>
          {detail.labels.map((label) => (
            <li key={label.id}>
              <Badge size="xs" icon={false}>
                {label.name}
              </Badge>
            </li>
          ))}
        </ul>
      ) : null,
      fallback: t('none'),
    },
    {
      key: 'tags',
      label: t('tags'),
      value: tagGroups.length ? (
        <span className={local.value}>
          {tagGroups.map(([group, values]) => (
            <span key={group} className={local.tagGroup}>
              <span className={local.tagGroupName}>{group}</span>
              {values.map((value, index) => (
                <span key={`${value}-${index}`}>
                  {index ? ', ' : null}
                  {value}
                </span>
              ))}
            </span>
          ))}
        </span>
      ) : null,
      fallback: t('none'),
    },
    {
      key: 'favourite',
      label: t('favourite'),
      // Unknown while loading or failed: never "No" by default.
      value: favourite.data ? (favourite.data.is_favourite ? t('yes') : t('no')) : null,
      fallback:
        identity && favourite.isError
          ? base('header.favouriteError')
          : base('header.favouriteLoading'),
    },
    relationRow('company', t('companies')),
    relationRow('initiative', t('initiatives')),
    relationRow('hat', t('hats')),
  ]
  return (
    <DetailCard
      title={t('filing')}
      action={
        <TextAction asChild>
          <Link href={relationshipsHref}>{t('allRelationships')}</Link>
        </TextAction>
      }
    >
      <FactList rows={rows} />
      {last && !complete ? <p className={local.status}>{t('relationshipsPartial')}</p> : null}
    </DetailCard>
  )
}

function NotesCard({ read, detail }: { read: ContactsV2DetailRead; detail: Detail }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const notes = recorded(detail.notes)
  return (
    <DetailCard title={t('notes')}>
      <FactList
        rows={[
          {
            label: t('freeNotes'),
            value: notes ? <p className={local.pre}>{notes}</p> : null,
            fallback: t('notRecorded'),
          },
        ]}
      />
      <LinkedNotes read={read} />
    </DetailCard>
  )
}

/** The identity read is authoritative for fields; linked collections read from their own owners. */
export function ContactData({
  read,
  onEdit,
  onChangePicture,
  identity,
  relationshipsHref,
  onChanged,
}: Props) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const detail = read.data
  if (!detail || !detail.capability.read)
    return <StateNotice kind="forbidden" message={t('unavailable')} />
  return (
    <>
      <IdentityCard detail={detail} onEdit={onEdit} onChangePicture={onChangePicture} />
      <ContactReachable read={read} detail={detail} onChanged={onChanged} />
      <ContactSourceLinks
        key={`${read.scope.tenant_id}:${read.scope.principal_id}:${detail.id}`}
        read={read}
        onChanged={onChanged}
      />
      <FilingCard
        read={read}
        detail={detail}
        identity={identity}
        relationshipsHref={relationshipsHref}
      />
      <NotesCard read={read} detail={detail} />
    </>
  )
}
