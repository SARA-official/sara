'use client'

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button } from '@/design-system'
import { Composer, type ComposerReply } from '@/features/communication/compose/Composer'
import { USE_DRAWER_COMPOSER } from '@/features/communication/compose/composer-flags'
import { closeComposer, openComposer } from '@/features/communication/compose/composer-host-store'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import type { OutboundAttachment, OutboundDeliveryState } from '@/lib/api/outbound'
import { useOutboundCapabilities } from '@/lib/queries/outbound'

interface TriggerArgs {
  open: () => void
  disabled: boolean
  label: string
  /** Why the entry is unavailable, when it is. */
  reason: string | null
  /** Composing works, but Core says sending does not yet (and why): a hint, not a block. */
  sendHint: string | null
}

interface Props {
  read: ContactsV2DetailRead
  draftId?: string | null
  reply?: ComposerReply | null
  availableAttachments?: OutboundAttachment[]
  /** Replaces the default button, e.g. the header's primary action. */
  renderTrigger?: (args: TriggerArgs) => ReactNode
  /**
   * This entry owns the page's composer: it follows `?compose=new|<draftId>` (reload and
   * back/forward reopen the draft), keeps the URL in step with the draft being edited, and
   * answers `requestContactCompose` from other parts of the page. One per contact page.
   */
  ownsUrl?: boolean
}

/** What another part of the contact page asks the composer to open. */
export interface ContactComposeRequest {
  contactId: string
  /** A saved draft; with `send`, the draft that send was frozen from. */
  draftId?: string | null
  /** Answer this message: Core's reply context from the Communication read. */
  reply?: ComposerReply | null
  /** Open straight on this send's delivery state. */
  send?: { id: string; state: OutboundDeliveryState } | null
}

type ComposeOwner = (request: ContactComposeRequest) => boolean
const owners = new Set<ComposeOwner>()

/**
 * Opens the contact page's composer, which the header owns. Returns false when no composer for
 * this contact is mounted (e.g. the contact is in the trash), so the caller can say so.
 */
export function requestContactCompose(request: ContactComposeRequest): boolean {
  for (const owner of [...owners]) if (owner(request)) return true
  return false
}

export const COMPOSE_PARAM = 'compose'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** `?compose=new` → a new draft, `?compose=<uuid>` → that draft, anything else → closed. */
export function readComposeParam(
  value: string | null
): { open: false } | { open: true; draftId: string | null } {
  if (value === 'new') return { open: true, draftId: null }
  if (value && UUID.test(value)) return { open: true, draftId: value.toLowerCase() }
  return { open: false }
}

/** The same URL with `compose` set or removed; every other parameter is kept. */
export function composeHref(pathname: string, search: string, value: string | null): string {
  const params = new URLSearchParams(search)
  if (value) params.set(COMPOSE_PARAM, value)
  else params.delete(COMPOSE_PARAM)
  const query = params.toString()
  return query ? `${pathname}?${query}` : pathname
}

/** Contact supplies context only; Core retains draft, capability and send authority. */
export function ContactComposeEntry({
  read,
  draftId,
  reply,
  availableAttachments,
  renderTrigger,
  ownsUrl = false,
}: Props) {
  const t = useTranslations('crm.contactsV2')
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const contact = read.data
  const contactId = contact?.id ?? null
  const capabilities = useOutboundCapabilities(contactId, null, Boolean(contactId))
  const [localOpen, setLocalOpen] = useState(false)
  // In-memory context of the open request; the URL carries only the draft.
  const [context, setContext] = useState<Pick<ContactComposeRequest, 'reply' | 'send'>>({})
  const url = ownsUrl ? readComposeParam(searchParams.get(COMPOSE_PARAM)) : null
  const open = url ? url.open : localOpen
  const openDraftId = url ? (url.open ? url.draftId : null) : (draftId ?? null)

  const replaceCompose = useCallback(
    (value: string | null) => {
      // The live location, not a render-time snapshot: two changes can follow each other fast.
      const search =
        typeof window === 'undefined' ? searchParams.toString() : window.location.search
      router.replace(composeHref(pathname, search, value), { scroll: false })
    },
    [pathname, router, searchParams]
  )

  const openWith = useCallback(
    (request: Omit<ContactComposeRequest, 'contactId'>) => {
      setContext({ reply: request.reply ?? null, send: request.send ?? null })
      if (ownsUrl) replaceCompose(request.draftId ?? 'new')
      else setLocalOpen(true)
    },
    [ownsUrl, replaceCompose]
  )

  const openRef = useRef(openWith)
  openRef.current = openWith
  useEffect(() => {
    if (!ownsUrl || !contactId) return
    const owner: ComposeOwner = (request) => {
      if (request.contactId.toLowerCase() !== contactId.toLowerCase()) return false
      openRef.current(request)
      return true
    }
    owners.add(owner)
    return () => {
      owners.delete(owner)
    }
  }, [ownsUrl, contactId])

  // A reply or send context belongs to the request that opened the composer: it ends when the
  // composer closes (not before it opens, while the URL change is still on its way).
  const wasOpen = useRef(open)
  useEffect(() => {
    if (wasOpen.current && !open) setContext({})
    wasOpen.current = open
  }, [open])

  // Drawer path: the host renders the composer; this entry only opens and closes it.
  const sessionId = useRef<string | null>(null)
  const lastDraft = useRef<string | null>(null)
  /** Address list the open request was built with; the contact loads after the route opens it. */
  const openedKey = useRef<string | null>(null)
  const draftRef = useRef(openDraftId)
  draftRef.current = openDraftId
  const replaceRef = useRef(replaceCompose)
  replaceRef.current = replaceCompose
  const drawerContact = contact ?? null
  const recipientName = drawerContact?.display_name ?? ''
  const drawerEmails = drawerContact
    ? drawerContact.channels
        .filter((channel) => channel.type === 'email' && !channel.ambiguous)
        .map((channel) => channel.normalized_value)
    : []
  const primaryAddress =
    drawerContact?.channels.find(
      (channel) => channel.type === 'email' && !channel.ambiguous && channel.primary
    )?.normalized_value ??
    drawerEmails[0] ??
    null
  const drawerKey = drawerEmails.join(',')
  useEffect(() => {
    if (!USE_DRAWER_COMPOSER) return
    if (!open || !contactId) {
      if (sessionId.current) {
        sessionId.current = null
        lastDraft.current = null
        openedKey.current = null
        closeComposer()
      }
      return
    }
    // A draft the composer itself reported (URL follows it) keeps the same session; any other
    // draft id (back/forward, another part of the page) is a new opening.
    // The contact arrives after the route opens the composer: a request built without addresses is
    // opened again once they are known (the untouched composer restarts with the address in To).
    const lateAddresses = openedKey.current === '' && drawerKey !== ''
    if (sessionId.current && draftRef.current === lastDraft.current && !lateAddresses) return
    openedKey.current = drawerKey
    sessionId.current = `${contactId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
    lastDraft.current = draftRef.current
    openComposer(
      {
        id: sessionId.current,
        contactId,
        contactAddresses: drawerKey ? drawerKey.split(',') : [],
        initialTo: primaryAddress ? [primaryAddress] : [],
        draftId: draftRef.current,
        reply: context.reply ?? reply ?? null,
        send: context.send ?? null,
        availableAttachments,
        recipient: { name: recipientName, subtitle: primaryAddress, company: drawerContact?.primary_company?.name ?? null },
      },
      {
        onDraftChange: ownsUrl
          ? (next) => {
              lastDraft.current = next ?? null
              replaceRef.current(next ?? null)
            }
          : undefined,
        onClose: () => {
          sessionId.current = null
          lastDraft.current = null
          openedKey.current = null
          if (ownsUrl) replaceRef.current(null)
          else setLocalOpen(false)
        },
      }
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, contactId, openDraftId, drawerKey])
  useEffect(
    () => () => {
      if (sessionId.current) {
        sessionId.current = null
        closeComposer()
      }
    },
    []
  )

  if (!contact) return null
  const emails = contact.channels
    .filter((channel) => channel.type === 'email' && !channel.ambiguous)
    .map((channel) => channel.normalized_value)
  const capability = capabilities.data
  const detailReason =
    contact.lifecycle.state !== 'active'
      ? t('detail3.composeTrashed')
      : !contact.capability.read
        ? t('forbidden')
        : emails.length === 0
          ? t('detail3.composeNoAddress')
          : null
  // Core's capability decides; while it loads the detail read's own answer stands.
  const coreReason =
    capability && !capability.can_compose
      ? capability.compose_reason_code
        ? t(`compose.composeReason.${capability.compose_reason_code}`)
        : t('compose.unavailable')
      : null
  const reason = coreReason ?? detailReason
  const sendHint =
    capability && capability.can_compose && !capability.can_send && capability.send_reason_code
      ? t(`compose.sendReason.${capability.send_reason_code}`)
      : null
  const label = reply ? t('compose.reply') : t('slots.compose')
  const trigger = () => openWith({ draftId: draftId ?? null, reply: reply ?? null })

  return (
    <>
      {renderTrigger ? (
        renderTrigger({ open: trigger, disabled: reason !== null, label, reason, sendHint })
      ) : (
        <Button
          type="button"
          variant="secondary"
          disabled={reason !== null}
          title={reason ?? sendHint ?? undefined}
          onClick={trigger}
        >
          {label}
        </Button>
      )}
      {!USE_DRAWER_COMPOSER && open ? (
        <Composer
          open={open}
          onOpenChange={(next) => {
            if (next) return
            if (ownsUrl) replaceCompose(null)
            else setLocalOpen(false)
          }}
          contactId={contact.id}
          contactAddresses={emails}
          draftId={openDraftId}
          reply={context.reply ?? reply ?? null}
          send={context.send ?? null}
          availableAttachments={availableAttachments}
          onDraftChange={ownsUrl ? (next) => replaceCompose(next ?? null) : undefined}
        />
      ) : null}
    </>
  )
}
