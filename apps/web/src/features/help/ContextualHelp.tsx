'use client'

import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import type { ProductHelpArticle } from '@sara/contracts/src/product-help'
import {
  Button,
  MOBILE_BAR_ACTION_SLOT,
  MobileDrawer,
  Popover,
  PopoverContent,
  PopoverTrigger,
  TOP_HEADER_ACTION_SLOT,
} from '@/design-system'

import { findContextHelpArticle, helpArticleHref, resolveProductHelpLocale } from './help-routing'
import styles from './ContextualHelp.module.css'

/** The general Help destination — the one the sidebar's former Help entry opened. */
const HELP_HOME_HREF = '/help'

function isHelpRoute(pathname: string): boolean {
  return pathname === HELP_HOME_HREF || pathname.startsWith(`${HELP_HOME_HREF}/`)
}

interface ContextualHelpProps {
  pathname: string
}

interface HelpSlot {
  kind: 'desktop' | 'mobile'
  node: Element
}

export function ContextualHelp({ pathname }: ContextualHelpProps) {
  const locale = resolveProductHelpLocale(useLocale())
  const t = useTranslations('help.context')
  const article = useMemo(() => findContextHelpArticle(pathname), [pathname])
  const [slots, setSlots] = useState<HelpSlot[]>([])
  const [desktopOpen, setDesktopOpen] = useState(false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const mobileTriggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const desktopSlot = document.querySelector(TOP_HEADER_ACTION_SLOT)
    const mobileSlot = document.querySelector(MOBILE_BAR_ACTION_SLOT)
    const nextSlots: HelpSlot[] = []
    if (desktopSlot) nextSlots.push({ kind: 'desktop', node: desktopSlot })
    if (mobileSlot) nextSlots.push({ kind: 'mobile', node: mobileSlot })
    setSlots(nextSlots)
  }, [pathname])

  useEffect(() => {
    setDesktopOpen(false)
    setMobileOpen(false)
  }, [pathname])

  // Help itself needs no way to Help. Every other route gets the trigger, with or without an
  // article of its own: it is the shell's only standing path to Help.
  if (isHelpRoute(pathname)) return null

  const title = article ? article.content[locale].title : t('fallbackTitle')
  const summary = article ? article.content[locale].summary : t('fallbackSummary')
  const openLabel = article ? t('openFor', { title }) : t('openHelp')

  return (
    <>
      {slots.map((slot) =>
        slot.kind === 'desktop'
          ? createPortal(
              <Popover key="context-help-desktop" open={desktopOpen} onOpenChange={setDesktopOpen}>
                <PopoverTrigger asChild>
                  <Button
                    iconOnly
                    icon="navigation.help"
                    variant="ghost"
                    size="md"
                    aria-label={openLabel}
                    title={openLabel}
                  />
                </PopoverTrigger>
                <PopoverContent align="end" width="2xl" aria-label={t('panelLabel')}>
                  <ContextHelpContent
                    article={article}
                    title={title}
                    summary={summary}
                    onNavigate={() => setDesktopOpen(false)}
                  />
                </PopoverContent>
              </Popover>,
              slot.node,
              'context-help-desktop'
            )
          : createPortal(
              <Button
                key="context-help-mobile"
                ref={mobileTriggerRef}
                iconOnly
                icon="navigation.help"
                variant="ghost"
                size="md"
                data-sara-bar-kind="help"
                aria-label={openLabel}
                title={openLabel}
                aria-haspopup="dialog"
                aria-expanded={mobileOpen}
                aria-controls={mobileOpen ? 'context-help-mobile-sheet' : undefined}
                onClick={() => setMobileOpen(true)}
              />,
              slot.node,
              'context-help-mobile'
            )
      )}

      <MobileDrawer
        id="context-help-mobile-sheet"
        open={mobileOpen}
        onOpenChange={setMobileOpen}
        title={title}
        description={summary}
        closeLabel={t('close')}
        resizeLabel={t('grabber')}
        routeKey={pathname}
        getRouteFocusTarget={() =>
          document.querySelector<HTMLElement>('[data-sara-app-frame] main')
        }
        getReturnFocusTarget={() => mobileTriggerRef.current}
      >
        <ContextHelpContent
          article={article}
          title={title}
          summary={summary}
          compact
          onNavigate={() => setMobileOpen(false)}
        />
      </MobileDrawer>
    </>
  )
}

function ContextHelpContent({
  article,
  title,
  summary,
  compact = false,
  onNavigate,
}: {
  article: ProductHelpArticle | null
  title: string
  summary: string
  compact?: boolean
  onNavigate: () => void
}) {
  const t = useTranslations('help.context')

  return (
    <div className={styles.content} data-compact={compact || undefined}>
      {!compact ? (
        <div className={styles.copy}>
          <span className={styles.eyebrow}>{t('eyebrow')}</span>
          <h2>{title}</h2>
          <p>{summary}</p>
        </div>
      ) : null}

      <div className={styles.actions}>
        {article ? (
          <Button asChild variant="primary">
            <Link href={helpArticleHref(article.slug)} onClick={onNavigate}>
              {t('readArticle')}
            </Link>
          </Button>
        ) : null}
        <Button asChild variant={article ? 'secondary' : 'primary'}>
          <Link href={HELP_HOME_HREF} onClick={onNavigate}>
            {t('openHelp')}
          </Link>
        </Button>
      </div>
    </div>
  )
}
