'use client'

import { useCallback, useEffect, useId, useRef, useState, type FocusEvent, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Avatar,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  MobileSelectSheet,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  type IconName,
} from '@/design-system'
import { useMobileNavigationViewport } from '@/design-system/layout/MobileNavigation'
import { rewriteStorageUrl } from '@/lib/api-config'
import type { EmailActionCapability, EmailMailAction } from '@/lib/api/email-gate-emails'
import { EmailRecipientLines, type MailRecipients } from './EmailRecipientLines'
import styles from './EmailReadingHeader.module.css'
import { formatDisplayStamp } from '@/i18n/formats'
import { resolveClientTimezone } from '@/lib/locale-cookie'


/**
 * Name handed to the avatar so its initials never come out empty: the display name when it has letters
 * or digits, else the address (its local part split at . _ - +), else null (the avatar's contact glyph).
 */
export function avatarNameFor(senderName: string, senderAddress: string): string | null {
  const clean = (value: string) =>
    value
      .replace(/<[^>]*>/gu, ' ')
      .replace(/["'()[\]]/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim()
  const hasLetter = (value: string) => /[\p{L}\p{N}]/u.test(value)
  const name = clean(senderName)
  if (hasLetter(name) && !name.includes('@')) return name
  const address = clean(name.includes('@') ? name : senderAddress)
  const local = address.split('@')[0]?.replace(/[._+-]+/gu, ' ').trim() ?? ''
  return hasLetter(local) ? local : null
}

/** An avatar image source that can be requested at all: an absolute http(s) URL or a rooted path. */
function usableAvatarSource(value: string | null | undefined): string | undefined {
  const url = value?.trim()
  if (!url) return undefined
  const resolved = rewriteStorageUrl(url) || url
  return /^(https?:\/\/|\/(?!\/))/iu.test(resolved) ? resolved : undefined
}

/** The pinned state of the action bar is a per-browser decision, not a per-mail one. */
const ACTION_BAR_PINNED_KEY = 'emails-v2:action-bar-pinned'
/** Longer than the close transition (1.5 x the open duration); the bar stays in flow until then. */
const ACTION_BAR_CLOSE_MS = 420

let pinnedCache: boolean | null = null

function readPinned(): boolean {
  if (pinnedCache !== null) return pinnedCache
  try {
    pinnedCache = window.localStorage.getItem(ACTION_BAR_PINNED_KEY) === '1'
  } catch {
    pinnedCache = false
  }
  return pinnedCache
}

function writePinned(value: boolean) {
  pinnedCache = value
  try {
    window.localStorage.setItem(ACTION_BAR_PINNED_KEY, value ? '1' : '0')
  } catch {
    // Storage can be blocked; the state then lives for this page view only.
  }
}

export type ReadingDateStep = 0 | 1 | 2 | 3

/**
 * Pure formatter for the four width steps of the sender-row date:
 * 0 "5. November 2026, 09:20", 1 "5. Nov. 2026, 09:20", 2 "5.11.2026, 09:20", 3 "5.11., 09:20".
 * Returns null for a missing or invalid date.
 */
export function formatReadingDate(
  value: string | null | undefined,
  step: ReadingDateStep,
  locale = 'de'
): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const timeZone = resolveClientTimezone()
  const civil = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone })
  const now = new Date()
  // Today shows the time alone; the year appears only for another year.
  if (civil.format(date) === civil.format(now)) return formatDisplayStamp(locale, date, timeZone, { now })
  const year: Intl.DateTimeFormatOptions =
    civil.format(date).slice(0, 4) === civil.format(now).slice(0, 4) ? {} : { year: 'numeric' }
  const dateOptions: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: step === 0 ? 'long' : step === 1 ? 'short' : 'numeric',
    ...(step === 3 ? {} : year),
    ...(step === 3 && year.year ? { year: '2-digit' } : {}),
  }
  const day = new Intl.DateTimeFormat(locale, { ...dateOptions, timeZone }).format(date)
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(date)
  return `${day}, ${time}`
}

export interface EmailReadingHeaderProps {
  subject: string | null
  senderName: string
  senderAddress: string
  avatarUrl?: string | null
  /** ISO timestamp shown in the sender row. */
  receivedAt: string | null
  /** Who the mail went to (An, Cc, Bcc, Reply-To), shown under the sender row. */
  recipients?: MailRecipients
  detailsOpen: boolean
  onToggleDetails: () => void
  /** Reply; the same callback drives the title-row button and the card's suggestion button. */
  onReply?: () => void
  /** Wired only where the product supports them; otherwise the button stays visible and disabled. */
  onReplyAll?: () => void
  onForward?: () => void
  onArchive?: () => void
  onSnooze?: () => void
  onTrash?: () => void
  onRestore?: () => void
  onSetFlag?: () => void
  onClearFlag?: () => void
  onMarkUnread?: () => void
  /** Per action support of the account this mail belongs to; an unavailable action stays disabled with its reason. */
  actionCapabilities?: Partial<Record<EmailMailAction, EmailActionCapability>>
  /** Display name of the account's provider ("Google", "Microsoft", "IMAP") for the unavailable hint. */
  providerLabel?: string
  /** Stored folders of the account; the move target is one of them. */
  moveTargets?: { id: string; name: string }[]
  onMove?: (targetId: string) => void
  /** Label choices per provider; loaded only when the label submenu opens. */
  labelChoices?: { available: boolean; reason?: string | null; items: { name: string; active: boolean }[] }
  onLoadLabels?: () => void
  onLabel?: (name: string, active: boolean) => void
  /** Slot for extra header content (for example a mobile back button) before the title row. */
  leading?: ReactNode
}

function ActionButton({
  icon,
  label,
  onClick,
  pressed,
  hint,
  blocked,
}: {
  icon: IconName
  label: string
  onClick?: () => void
  pressed?: boolean
  hint: string
  /** The account cannot perform this action: show it disabled even when a handler exists. */
  blocked?: boolean
}) {
  if (!onClick || blocked) {
    const text = `${label}: ${hint}`
    return (
      <Tooltip>
        <TooltipTrigger asChild appearance="bare">
          <span
            className={styles.disabledTrigger}
            tabIndex={0}
            {...({ 'aria-description': text } as Record<string, string>)}
          >
            <Button variant="ghost" size="sm" iconOnly icon={icon} aria-label={label} disabled />
          </span>
        </TooltipTrigger>
        <TooltipContent>{text}</TooltipContent>
      </Tooltip>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild appearance="bare">
        {/* A toggle that is on uses the Button's existing pressed look (neutral + aria-pressed: tint, border, link colour). */}
        <Button
          variant={pressed ? 'neutral' : 'ghost'}
          size="sm"
          iconOnly
          icon={icon}
          aria-label={label}
          aria-pressed={pressed}
          onClick={onClick}
        />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

export function EmailReadingHeader({
  subject,
  senderName,
  senderAddress,
  avatarUrl,
  receivedAt,
  recipients,
  detailsOpen,
  onToggleDetails,
  onReply,
  onReplyAll,
  onForward,
  onArchive,
  onSnooze,
  onTrash,
  onRestore,
  onSetFlag,
  onClearFlag,
  onMarkUnread,
  actionCapabilities,
  providerLabel,
  moveTargets,
  onMove,
  labelChoices,
  onLoadLabels,
  onLabel,
  leading,
}: EmailReadingHeaderProps) {
  const t = useTranslations('email.readingV2')
  const locale = useLocale()
  const steps: ReadingDateStep[] = [0, 1, 2, 3]
  const full = formatReadingDate(receivedAt, 0, locale)
  const resolvedAvatar = usableAvatarSource(avatarUrl)
  const avatarName = avatarNameFor(senderName, senderAddress)
  const notWired = t('notWired')
  /** Disabled hint for one action: the capability reason when the account cannot do it, else "not wired". */
  const actionHint = (action: EmailMailAction): string => {
    const capability = actionCapabilities?.[action]
    if (capability?.state !== 'unavailable') return notWired
    const base = t('actionUnavailable', { provider: providerLabel ?? '' }).trim()
    const reason = capability.reason
    if (!reason) return base
    const key = `actionUnavailableReasons.${reason}` as const
    return t.has(key) ? `${base}: ${t(key)}` : base
  }
  const blocked = (action: EmailMailAction): boolean => actionCapabilities?.[action]?.state === 'unavailable'
  const archiveHint = actionHint('archive')
  const menuActions = [
    ['trash', 'trash', onTrash],
    ['restore', 'restore', onRestore],
    ['set_flag', 'setFlag', onSetFlag],
    ['set_flag', 'clearFlag', onClearFlag],
    ['set_read', 'markUnread', onMarkUnread],
  ] as const
  const actionsId = useId()
  const isPhone = useMobileNavigationViewport()
  const tNav = useTranslations('navigation.chatFooter')
  const actionsT = useTranslations('common.actions')
  const [picker, setPicker] = useState<'move' | 'label' | null>(null)
  useEffect(() => { if (!isPhone) setPicker(null) }, [isPhone])

  // Action bar: hover opens it over the subject, a click pins it open (in flow, the subject wraps).
  // The pinned state is a per-browser decision, stored once, never per mail.
  const [pinned, setPinned] = useState<boolean>(() => pinnedCache ?? false)
  const [hover, setHover] = useState(false)
  const [keyboardFocus, setKeyboardFocus] = useState(false)
  // After a click that closes the bar the pointer still rests on the button: no re-open until it leaves.
  const [holdClosed, setHoldClosed] = useState(false)
  const [closing, setClosing] = useState(false)
  const [motion, setMotion] = useState(false)
  const closeTimer = useRef<number | null>(null)

  useEffect(() => {
    const stored = readPinned()
    setPinned(stored)
    // Transitions start only after the stored state is applied, so a pinned bar does not animate in on load.
    const frame = window.requestAnimationFrame(() => setMotion(true))
    return () => {
      window.cancelAnimationFrame(frame)
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    }
  }, [])

  const togglePinned = useCallback(() => {
    const next = !pinned
    setPinned(next)
    writePinned(next)
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    if (next) {
      setClosing(false)
      setHoldClosed(false)
    } else {
      setHoldClosed(true)
      setClosing(true)
      closeTimer.current = window.setTimeout(() => setClosing(false), ACTION_BAR_CLOSE_MS)
    }
  }, [pinned])

  const [moreOpen, setMoreOpen] = useState(false)
  const open = pinned || moreOpen || Boolean(picker) || (!holdClosed && (hover || keyboardFocus))

  const handleFocus = (event: FocusEvent<HTMLDivElement>) => {
    if (event.target.matches(':focus-visible')) setKeyboardFocus(true)
  }
  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setKeyboardFocus(false)
    setHoldClosed(false)
  }

  return (
    <TooltipProvider delayDuration={200}>
      <header
        className={styles.root}
        data-email-reading-header=""
        data-phone={isPhone || undefined}
        data-bar-open={open || undefined}
      >
        {leading}
        <div className={styles.titleRow}>
          <h2 className={styles.title} data-email-subject="" title={isPhone ? subject?.trim() || undefined : undefined}>
            {subject?.trim() || t('noSubject')}
          </h2>
          <div className={styles.controls}>
            <div
              className={styles.fold}
              data-open={open || undefined}
              data-pinned={pinned || undefined}
              data-bordered={pinned || closing || undefined}
              data-motion={motion || undefined}
              // Touch has no hover: a tap pins the bar (in flow), it never opens the overlay.
              onPointerEnter={(event) => setHover(event.pointerType !== 'touch')}
              onPointerLeave={() => {
                setHover(false)
                setHoldClosed(false)
              }}
              onFocus={handleFocus}
              onBlur={handleBlur}
            >
              <Tooltip>
                <TooltipTrigger asChild appearance="bare">
                  <Button
                    variant="ghost"
                    size={isPhone ? 'md' : 'sm'}
                    iconOnly
                    icon="action.more"
                    aria-label={t('actionsToggle')}
                    aria-expanded={pinned}
                    aria-controls={actionsId}
                    onClick={togglePinned}
                  />
                </TooltipTrigger>
                <TooltipContent>{pinned ? t('actionsUnpin') : t('actionsPin')}</TooltipContent>
              </Tooltip>
              <div
                id={actionsId}
                className={styles.bar}
                role="toolbar"
                aria-label={t('actions')}
              >
                <ActionButton icon="action.replyAll" label={t('replyAll')} onClick={onReplyAll} hint={notWired} />
                <ActionButton icon="action.forwardMessage" label={t('forward')} onClick={onForward} hint={notWired} />
                <ActionButton
                  icon="action.archive"
                  label={t('archive')}
                  onClick={onArchive}
                  hint={archiveHint}
                  blocked={blocked('archive')}
                />
                <ActionButton icon="action.snooze" label={t('snooze')} onClick={onSnooze} hint={notWired} />
                <ActionButton
                  icon="status.info"
                  label={t('details')}
                  onClick={onToggleDetails}
                  pressed={detailsOpen}
                  hint={notWired}
                />
                <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
                  <Tooltip>
                    <TooltipTrigger asChild appearance="bare">
                      <DropdownMenuTrigger asChild variant="ghost" appearance="bare">
                        <Button variant="ghost" size="sm" iconOnly icon="action.moreCircle" aria-label={t('more')} />
                      </DropdownMenuTrigger>
                    </TooltipTrigger>
                    <TooltipContent>{t('more')}</TooltipContent>
                  </Tooltip>
                  <DropdownMenuContent align="end" aria-label={t('more')}>
                    {menuActions.map(([action, label, handler]) => (
                      <DropdownMenuItem
                        key={label}
                        variant={action === 'trash' ? 'danger' : undefined}
                        disabled={!handler || blocked(action)}
                        onSelect={handler}
                        description={blocked(action) ? actionHint(action) : undefined}
                        data-action-reason={blocked(action) ? action : undefined}
                      >
                        {t(label)}
                      </DropdownMenuItem>
                    ))}
                    {(['archive', 'move', 'label', 'draft_to_sent', 'send'] as const).map(action =>
                      blocked(action) ? (
                        <DropdownMenuItem key={action} disabled data-action-reason={action}
                          description={actionHint(action)}>
                          {action === 'archive' ? t('archive') : t(`unavailableActions.${action}`)}
                        </DropdownMenuItem>
                      ) : null
                    )}
                    {(!blocked('move') || !blocked('label')) && <DropdownMenuSeparator />}
                    {!blocked('move') && (isPhone ? (
                      <DropdownMenuItem disabled={!onMove || !moveTargets?.length} onSelect={() => setPicker('move')}>
                        {t('moveTo')}
                      </DropdownMenuItem>
                    ) : <DropdownMenuSub>
                      <DropdownMenuSubTrigger disabled={!onMove || !moveTargets?.length}>
                        {t('moveTo')}
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent aria-label={t('moveTo')}>
                        {(moveTargets ?? []).map((target) => (
                          <DropdownMenuItem key={target.id} onSelect={() => onMove?.(target.id)}>
                            {target.name}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>)}
                    {!blocked('label') && (isPhone ? (
                      <DropdownMenuItem disabled={!onLabel} onSelect={() => { setPicker('label'); onLoadLabels?.() }}>
                        {t('labels')}
                      </DropdownMenuItem>
                    ) : <DropdownMenuSub onOpenChange={(nextOpen) => { if (nextOpen) onLoadLabels?.() }}>
                      <DropdownMenuSubTrigger disabled={!onLabel}>
                        {t('labels')}
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent aria-label={t('labels')}>
                        {labelChoices?.available === false ? (
                          <DropdownMenuItem disabled>
                            {labelChoices.reason === 'IMAP_KEYWORDS_UNAVAILABLE' ? t('actionUnavailableReasons.IMAP_KEYWORDS_UNAVAILABLE') : t('labelsUnavailable')}
                          </DropdownMenuItem>
                        ) : !labelChoices ? (
                          <DropdownMenuItem disabled>{t('labelsLoading')}</DropdownMenuItem>
                        ) : labelChoices.items.length === 0 ? (
                          <DropdownMenuItem disabled>{t('labelsEmpty')}</DropdownMenuItem>
                        ) : (
                          labelChoices.items.map((item) => (
                            <DropdownMenuItem key={item.name} icon={item.active ? 'action.approve' : undefined} onSelect={() => onLabel?.(item.name, item.active)}>
                              {item.name}
                            </DropdownMenuItem>
                          ))
                        )}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>)}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
            {isPhone ? (
              <Button
                variant="secondary"
                size="md"
                iconOnly
                icon="action.reply"
                aria-label={t('reply')}
                disabled={!onReply}
                onClick={onReply}
              />
            ) : (
              <Button
                variant="secondary"
                size="sm"
                leadingIcon="action.reply"
                disabled={!onReply}
                onClick={onReply}
                aria-keyshortcuts="R"
              >
                {t('reply')}
                <kbd className={styles.kbd} aria-hidden="true">
                  R
                </kbd>
              </Button>
            )}
          </div>
        </div>

        <div className={styles.senderRow}>
          {avatarName ? (
            <Avatar size="md" name={avatarName} src={resolvedAvatar} />
          ) : (
            <Avatar size="md" label={t('senderAvatar')} src={resolvedAvatar} />
          )}
          <div className={styles.senderText}>
            <span className={styles.name}>{senderName}</span>
            {senderAddress && senderAddress !== senderName ? (
              <span className={styles.address}>{senderAddress}</span>
            ) : null}
          </div>
          {full && receivedAt ? (
            <time className={styles.date} dateTime={receivedAt}>
              {steps.map((step) => (
                <span key={step} className={styles.dateStep} data-step={step}>
                  {formatReadingDate(receivedAt, step, locale)}
                </span>
              ))}
            </time>
          ) : (
            <span className={styles.date}>{t('noDate')}</span>
          )}
        </div>
        {recipients ? (
          <EmailRecipientLines recipients={recipients} senderAddress={senderAddress} />
        ) : null}
      </header>
      {isPhone && picker && (
        <MobileSelectSheet
          closeLabel={actionsT('close')}
          open
          onOpenChange={next => { if (!next) setPicker(null) }}
          title={picker === 'move' ? t('moveTo') : t('labels')}
          groups={[{
            id: picker,
            options: picker === 'move'
              ? (moveTargets ?? []).map(target => ({ id: target.id, label: target.name }))
              : (labelChoices?.available ? labelChoices.items : []).map(item => ({
                  id: item.name, label: item.name, icon: item.active ? 'action.approve' as const : undefined,
                })),
          }]}
          onSelect={({ id }) => {
            if (picker === 'move') onMove?.(id)
            else {
              const item = labelChoices?.items.find(choice => choice.name === id)
              if (item) onLabel?.(item.name, item.active)
            }
          }}
          searchLabel={t('searchChoices')}
          searchPlaceholder={t('searchChoices')}
          clearLabel={t('clearChoiceSearch')}
          emptyLabel={query => {
            if (picker === 'move') return t('noMatchingChoices')
            if (!labelChoices) return t('labelsLoading')
            if (!labelChoices.available) return labelChoices.reason === 'IMAP_KEYWORDS_UNAVAILABLE'
              ? t('actionUnavailableReasons.IMAP_KEYWORDS_UNAVAILABLE') : t('labelsUnavailable')
            return query ? t('noMatchingChoices') : t('labelsEmpty')
          }}
          resizeLabel={t('resizeChoices')}
          pointLabels={{ compact: tNav('sizeCompact'), half: tNav('sizeHalf'), full: tNav('sizeFull') }}
        />
      )}
    </TooltipProvider>
  )
}
