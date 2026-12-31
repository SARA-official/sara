'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
import {
  Avatar,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SaraIcon,
} from '@/design-system'
import {
  ContactsV2HttpError,
  patchContactsV2,
  setContactsV2Favourite,
  setContactActive,
  type ContactsV2DetailRead,
} from '@/lib/api/contacts'
import {
  invalidateContactsV2,
  invalidateContactsV2Personal,
  useContactsV2Favourite,
  type ContactsAuthIdentity,
} from '@/lib/queries/contacts'
import { toast } from '@/lib/toast'
import { privateAvatarUrl } from '../editors/AvatarEditor'
import { ContactComposeEntry } from './ContactComposeEntry'
import { ContactHeaderLabels } from './ContactHeaderLabels'
import { ContactDeleteFlow } from './lifecycle/ContactDeleteFlow'
import { ContactTrashBanner } from './lifecycle/ContactTrashBanner'
import { initialsOf } from './DetailBlocks'
import styles from './detail.module.css'

interface Props {
  read: ContactsV2DetailRead
  returnHref: string
  identity: ContactsAuthIdentity | null
  /** Opens the one contact editor, the same one the Data tab uses. */
  onEdit?: () => void
  onChangePicture?: () => void
  /** The detail changed on the server (formality); reread it. */
  onChanged?: () => void
}

type Formality = 'du' | 'Sie' | 'unknown'

function safeWebHref(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

/** The detail read, including its version and capability, is the only header authority. */
export function ContactHeader({
  read,
  returnHref,
  identity,
  onEdit,
  onChangePicture,
  onChanged,
}: Props) {
  const t = useTranslations('crm.contactsV2')
  const td = useTranslations('crm.contactsV2.detail3')
  const tLifecycle = useTranslations('crm.contactsV2.lifecycle2')
  const ta = useTranslations('crm.contactsV2.activityActions')
  const queryClient = useQueryClient()
  const router = useRouter()
  const detail = read.data
  const favourite = useContactsV2Favourite(identity, detail?.id ?? '')
  const [favouritePending, setFavouritePending] = useState(false)
  const [favouriteError, setFavouriteError] = useState(false)
  const [formalityPending, setFormalityPending] = useState(false)
  const [formalityError, setFormalityError] = useState<'conflict' | 'failed' | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [activityPending, setActivityPending] = useState(false)
  if (!detail) return null
  const isTrash = detail.lifecycle.state === 'trash'
  const active = detail.lifecycle.state === 'active'
  const canWrite = active && detail.capability.write
  const phone = detail.channels.find(
    (channel) => channel.type === 'phone' && channel.primary && !channel.ambiguous
  )
  const profile = safeWebHref(detail.linkedin_url)
  const canCall = active && detail.capability.read && Boolean(phone)
  const canDelete = !isTrash && canWrite && detail.capability.action_types.includes('delete')
  // Same order as the contacts list: the company role, else the contact's own role field.
  const role = detail.primary_company?.role_title ?? detail.role ?? null
  const company = detail.primary_company?.name ?? null
  const subtitle = [role, company].filter(Boolean).join(' · ')
  const formality: Formality = detail.formality ?? 'unknown'
  const formalityText = (value: Formality) =>
    value === 'du'
      ? t('header.formalityDu')
      : value === 'Sie'
        ? t('header.formalitySie')
        : t('header.formalityUnknown')
  const favouriteKnown = Boolean(favourite.data)
  const isFavourite = favourite.data?.is_favourite ?? false
  const canFavourite = Boolean(identity) && canWrite && favouriteKnown
  // While the personal favourite is loading or failed its state is unknown, not "not a favourite".
  const favouriteTitle = !favouriteKnown
    ? identity && favourite.isError
      ? t('header.favouriteError')
      : t('header.favouriteLoading')
    : isFavourite
      ? td('favouriteRemove')
      : td('favouriteAdd')

  async function toggleFavourite() {
    if (!identity || !favourite.data || favouritePending) return
    setFavouritePending(true)
    setFavouriteError(false)
    try {
      await setContactsV2Favourite(detail!.id, {
        is_favourite: !favourite.data.is_favourite,
        expected_version: favourite.data.record_version,
      })
      await Promise.all([
        invalidateContactsV2Personal(queryClient, identity, 'favourite', detail!.id),
        invalidateContactsV2(queryClient, read, 'favourite', [detail!.id]),
      ])
    } catch {
      setFavouriteError(true)
    } finally {
      setFavouritePending(false)
    }
  }

  async function setFormality(next: Formality) {
    if (!canWrite || formalityPending || next === formality) return
    setFormalityPending(true)
    setFormalityError(null)
    try {
      await patchContactsV2(detail!.id, { formality: next }, detail!.record_version)
      await invalidateContactsV2(queryClient, read, 'identity', [detail!.id])
      onChanged?.()
    } catch (error) {
      setFormalityError(
        error instanceof ContactsV2HttpError && error.status === 409 ? 'conflict' : 'failed'
      )
    } finally {
      setFormalityPending(false)
    }
  }

  return (
    <>
      <div className={styles.identity}>
        <Button
          asChild
          iconOnly
          icon="navigation.back"
          variant="ghost"
          size="sm"
          aria-label={t('backToContacts')}
        >
          <Link href={returnHref} />
        </Button>
        <Avatar
          decorative
          src={privateAvatarUrl(detail.avatar_url) ?? undefined}
          initials={initialsOf(detail)}
          loading="lazy"
        />
        <div className={styles.nameBlock}>
          <h1 className={styles.name} title={detail.display_name}>
            {detail.display_name}
          </h1>
          {favouriteKnown && isFavourite ? (
            <span className={styles.starMark} aria-hidden>
              <SaraIcon name="action.favourite" size="sm" decorative />
            </span>
          ) : null}
          {canWrite ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="neutral"
                  size="2xs"
                  shape="pill"
                  trailingIcon="action.expand"
                  disabled={formalityPending}
                  aria-label={td('formalityLabel', { value: formalityText(formality) })}
                >
                  {formalityText(formality)}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {(['du', 'Sie', 'unknown'] as const).map((value) => (
                  <DropdownMenuItem
                    key={value}
                    disabled={value === formality}
                    onSelect={() => void setFormality(value)}
                  >
                    {formalityText(value)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <span aria-label={td('formalityLabel', { value: formalityText(formality) })}>
              <Badge size="xs" icon={false}>
                {formalityText(formality)}
              </Badge>
            </span>
          )}
          {subtitle ? <span className={styles.subtitle}>{subtitle}</span> : null}
          <ContactHeaderLabels
            contactId={detail.id}
            labels={detail.labels}
            identity={identity}
            // A merged-away or trashed record keeps its labels readable, never editable.
            canWrite={canWrite && !detail.merged_into}
            onChanged={async () => {
              await Promise.all([
                invalidateContactsV2(queryClient, read, 'label', [detail.id]),
                // The list and the rail's label counts are filed under the list's own scope
                // revision, which the keys of a detail read do not reach. The personal label
                // invalidation makes every contacts read of this user stale, so they agree.
                identity
                  ? invalidateContactsV2Personal(queryClient, identity, 'labels')
                  : Promise.resolve(),
              ])
              onChanged?.()
            }}
          />
        </div>
        {isTrash ? null : (
          <div className={styles.actions} aria-label={t('slots.headerActions')}>
            {canCall ? (
              <Button
                asChild
                iconOnly
                icon="action.call"
                variant="neutral"
                size="sm"
                className={styles.hideNarrow}
                aria-label={td('call', { phone: phone!.value })}
                title={td('call', { phone: phone!.value })}
              >
                <a href={`tel:${phone!.normalized_value}`} />
              </Button>
            ) : (
              <Button
                iconOnly
                icon="action.call"
                variant="neutral"
                size="sm"
                disabledLook="dimmed"
                className={styles.hideNarrow}
                disabled
                aria-label={t('header.noPhone')}
                title={t('header.noPhone')}
              />
            )}
            {profile ? (
              <Button
                asChild
                iconOnly
                icon="navigation.external"
                variant="neutral"
                size="sm"
                className={styles.hideNarrow}
                aria-label={td('profile')}
                title={td('profile')}
              >
                <a href={profile} target="_blank" rel="noopener noreferrer" />
              </Button>
            ) : null}
            <ContactComposeEntry
              read={read}
              ownsUrl
              renderTrigger={({ open, disabled, reason, sendHint }) => (
                // A phone has no room for the label beside the name: it folds to the icon.
                <Button
                  size="sm"
                  leadingIcon="action.send"
                  foldLabel
                  disabled={disabled}
                  title={reason ?? sendHint ?? td('sendEmail')}
                  aria-label={td('sendEmail')}
                  onClick={open}
                >
                  {td('sendEmail')}
                </Button>
              )}
            />
            <Button
              iconOnly
              icon="action.favourite"
              variant="neutral"
              tone="amber"
              size="sm"
              disabledLook="dimmed"
              disabled={!canFavourite || favouritePending}
              aria-pressed={favouriteKnown ? isFavourite : undefined}
              aria-label={favouriteTitle}
              title={favouriteTitle}
              onClick={() => void toggleFavourite()}
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  iconOnly
                  icon="action.more"
                  variant="neutral"
                  size="sm"
                  aria-label={td('more')}
                  title={td('more')}
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {canCall ? (
                  <DropdownMenuItem
                    icon="action.call"
                    onSelect={() => {
                      window.location.href = `tel:${phone!.normalized_value}`
                    }}
                  >
                    {td('call', { phone: phone!.value })}
                  </DropdownMenuItem>
                ) : null}
                {onEdit ? (
                  <DropdownMenuItem icon="action.edit" disabled={!canWrite} onSelect={onEdit}>
                    {td('edit')}
                  </DropdownMenuItem>
                ) : null}
                {onChangePicture ? (
                  <DropdownMenuItem
                    icon="action.upload"
                    disabled={!canWrite}
                    onSelect={onChangePicture}
                  >
                    {td('changePicture')}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem
                  icon="action.merge"
                  disabled={!canWrite}
                  onSelect={() =>
                    router.push(`/contacts/review?tab=merge&with=${encodeURIComponent(detail.id)}`)
                  }
                >
                  {td('merge')}
                </DropdownMenuItem>
                {canWrite && detail.is_active !== undefined ? (
                  <DropdownMenuItem
                    disabled={activityPending}
                    onSelect={async () => {
                      setActivityPending(true)
                      try {
                        await setContactActive(detail.id, !detail.is_active)
                        await invalidateContactsV2(queryClient, read, 'lifecycle', [detail.id])
                      } catch {
                        toast.error({ title: ta('error') })
                      } finally {
                        setActivityPending(false)
                      }
                    }}
                  >
                    {ta(detail.is_active ? 'deactivate' : 'activate')}
                  </DropdownMenuItem>
                ) : null}
                {canDelete ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem icon="action.delete" onSelect={() => setDeleteOpen(true)}>
                      {tLifecycle('delete')}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
      {isTrash ? <ContactTrashBanner read={read} identity={identity} /> : null}
      {favouriteError ? (
        <p role="alert" className={styles.headNote}>
          {t('preferences.error')}
        </p>
      ) : null}
      {formalityError ? (
        <p role="alert" className={styles.headNote}>
          {formalityError === 'conflict' ? td('formalityConflict') : td('formalityFailed')}
        </p>
      ) : null}
      {/* Mounted outside the lifecycle branch so the flow survives the detail flipping to trash. */}
      <ContactDeleteFlow
        read={read}
        returnHref={returnHref}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
      />
    </>
  )
}
