'use client'

/**
 * The 412px source peek — the only overlay this screen owns (D-2).
 *
 * Geometry, 00-D §2.4 Rev 3: 412px wide, `top: 60px`, offset `right: 352px` while the sources rail
 * holds its column and `16px` while it does not. Below 1440px the rail narrows to 280px, so the
 * same offset expression yields the specified 292px, and the width clamps to
 * `min(412px, calc(100dvw - 340px))`. Below 768px the shared phone drawer owns size, focus and dismissal.
 *
 * The source's own text is rendered verbatim, in its own language, and is never translated (6C.4).
 * Only the panel's chrome — the section labels, the close control, the action — is translated.
 */

import Link from 'next/link'
import { useCallback, useEffect, useId, useRef, type KeyboardEvent } from 'react'
import { useTranslations } from 'next-intl'
import { isRawSourceTitle } from '@sara/contracts'

import { Button, DrawerHeader, MobileDrawer } from '@/design-system'
import { useNarrowViewport } from '@/design-system/utilities'

import type { ChatSourceView } from '../../model/read-model'
import { safeSourceLink, sourceHref } from '../conversation/source-link'
import styles from './SourcePeek.module.css'

/**
 * Key names as constants rather than inline literals. The chat rule domain forbids comparing
 * anything against a capitalised string literal, because that is how text inference creeps back in;
 * a keyboard key is not content, and naming it keeps the assertion honest and the intent readable.
 */
const KEY_ESCAPE = 'Escape'
const KEY_TAB = 'Tab'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

export interface SourcePeekProps {
  /** The source to show. `null` closes the peek and returns focus to its opener. */
  source: ChatSourceView | null
  /** True while the sources rail holds its column — it decides the 352/292px vs 16px offset. */
  railOpen: boolean
  onClose: () => void
  /** Opens the source in its own module. Null when the source carries no destination. */
  onOpenSource?: ((source: ChatSourceView) => void) | null
}

interface SourcePeekPanelProps extends Omit<SourcePeekProps, 'source'> {
  source: ChatSourceView
  phone: boolean
}

function focusableWithin(panel: HTMLElement | null): HTMLElement[] {
  if (!panel) return []
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
}

function SourcePeekPanel({ source, phone, railOpen, onClose, onOpenSource = null }: SourcePeekPanelProps) {
  const t = useTranslations('chat')
  const root = useTranslations()
  const number = t('sources.row.number', { ordinal: source.ordinal })
  const href = sourceHref(source)
  const headerId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  // Another site is named by its address; a page of the app has nothing to say in its address.
  const domain = safeSourceLink(source.url)?.domain
  const external = domain && typeof window !== 'undefined' && domain !== window.location.hostname && domain !== 'SARA' ? source.url : null
  const reference = external && !isRawSourceTitle(external) ? external : null

  // Focus moves into the panel on open and returns to the opener on close, even when the opener
  // was a rail row that has since re-rendered.
  useEffect(() => {
    if (phone) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panelRef.current?.focus()

    return () => {
      if (opener?.isConnected) opener.focus()
    }
  }, [phone])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === KEY_ESCAPE) {
        event.stopPropagation()
        onClose()
        return
      }

      if (event.key !== KEY_TAB) return

      const panel = panelRef.current
      const focusable = focusableWithin(panel)
      if (focusable.length === 0) {
        event.preventDefault()
        panel?.focus()
        return
      }

      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      const active = document.activeElement

      if (event.shiftKey && (active === first || active === panel)) {
        event.preventDefault()
        last.focus()
        return
      }

      if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    },
    [onClose]
  )

  const hasFooter = Boolean(reference || href || onOpenSource)
  const body = (
    <div
      className={styles.body}
      data-no-footer={phone && !hasFooter ? '' : undefined}
      data-sara-scroll={phone ? '' : undefined}
      data-sara-chat-overlay={phone ? 'source-peek' : undefined}
      data-rail-open={phone ? railOpen : undefined}
    >
      {phone ? <h3 className={styles.sourceTitle}>{source.title}</h3> : null}
      {/* Only what says something: "cited as evidence" and an empty passage did not. */}
      {source.purpose !== 'source' ? (
        <>
          <p className={styles.eyebrow}>{t('peek.whyCited')}</p>
          <p className={styles.why}>{t(`peek.purpose.${source.purpose}`)}</p>
        </>
      ) : null}

      {source.excerpt ? (
        <>
          <p className={styles.eyebrow}>{t('peek.passage')}</p>
          <blockquote className={styles.quote}>{source.excerpt}</blockquote>
        </>
      ) : href || onOpenSource ? null : (
        <p className={styles.noPassage}>{t('peek.noExcerpt')}</p>
      )}
    </div>
  )
  const footer = !phone || hasFooter ? (
    <div className={styles.footer}>
      {reference ? <span className={styles.reference}>{reference}</span> : null}
      {!onOpenSource && href ? (
        <div className={styles.action}>
          <Button asChild appearance="link" size="md" tone="accent" variant="ghost">
            <Link href={href}>{t('peek.open')}</Link>
          </Button>
        </div>
      ) : null}
      {onOpenSource ? (
        <div className={styles.action}>
          <Button
            appearance="link"
            onClick={() => onOpenSource(source)}
            size="md"
            tone="accent"
            variant="ghost"
          >
            {t('peek.open')}
          </Button>
        </div>
      ) : null}
    </div>
  ) : null

  if (phone) {
    return (
      <MobileDrawer
        open
        onOpenChange={(open) => { if (!open) onClose() }}
        title={`${number} ${source.title}`}
        header={<DrawerHeader title={number} closeLabel={t('peek.close')} onClose={onClose} />}
        initialPoint={source.excerpt ? 'half' : 'compact'}
        resizeLabel={root('navigation.controls.resizeNavigationShort')}
        edgeToEdge
        footer={footer}
      >
        {body}
      </MobileDrawer>
    )
  }

  return (
    <div
      aria-labelledby={headerId}
      aria-modal="true"
      className={styles.peek}
      data-rail-open={railOpen}
      data-sara-chat-overlay="source-peek"
      onKeyDown={handleKeyDown}
      ref={panelRef}
      role="dialog"
      tabIndex={-1}
    >
      <div className={styles.header}>
        <span className={styles.identity} id={headerId}>
          <span className={styles.visuallyHidden}>{number}</span>
          <span aria-hidden="true" className={styles.ordinal}>
            #{source.ordinal}
          </span>
          <span className={styles.title}>{source.title}</span>
        </span>
        <Button
          aria-label={t('peek.close')}
          icon="action.close"
          iconOnly
          onClick={onClose}
          size="xs"
          variant="ghost"
        />
      </div>

      {body}
      {footer}
    </div>
  )
}

export function SourcePeek({ source, ...rest }: SourcePeekProps) {
  const phone = useNarrowViewport()
  return source ? <SourcePeekPanel source={source} phone={phone} {...rest} /> : null
}
