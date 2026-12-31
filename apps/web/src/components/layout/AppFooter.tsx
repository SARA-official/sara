'use client'

import { useEffect, useState, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import { useTranslations } from 'next-intl'

import { PhoneFooter } from '@/design-system'

import { DEFAULT_PHONE_FOOTER_ROWS, readPhoneFooterRows, writePhoneFooterRows } from '@/lib/phone-footer-cookie'

import { usePhoneFooterStyle } from './PhoneFooterStyleProvider'
import { useShellMobileMenu } from './ShellNavigationContext'
import styles from './AppFooter.module.css'

// Its own chunk: a reader with the classic footer never loads it.
const LiquidAppFooter = dynamic(() => import('./liquid-footer/LiquidAppFooter').then((module) => module.LiquidAppFooter))

export interface AppFooterProps {
  /** What the route puts into the bar, left of the menu button (for Today: SARA and the Brief / At hand switch). */
  children: ReactNode
  /** `panel` tints the bar like a panel page. */
  surface?: 'canvas' | 'panel' | 'surface'
  /** The accessible name of the bar; defaults to "Menu". */
  label?: string
  /** Equal cells across the bar (see `PhoneFooter`). Today keeps its two-ends layout; Chat uses 5. */
  columns?: number
  /** Pill layout (see `PhoneFooter`): `lead` in cell 1, `children` as the pill's cells 2 to 4, the menu in cell 5. Chat and e-mail use it. */
  pill?: boolean
  /** Cell 1 of the pill layout (SARA). */
  lead?: ReactNode
  /** Called when the menu drawer opens or closes. */
  onMenuOpenChange?: (open: boolean) => void
}

/**
 * The app's phone footer: the design-system pattern `PhoneFooter` with the shell's own menu
 * (`useShellMobileMenu`: main destinations, everything else, search, roles) and its texts. Every
 * route that brings its own footer uses this one and only supplies the bar's route-specific
 * content as children; the menu button and the drawer are the same everywhere. Today is the
 * first route to use it.
 */
export function AppFooter({ children, surface = 'canvas', label, columns, pill, lead, onMenuOpenChange }: AppFooterProps) {
  const t = useTranslations('navigation')
  const menu = useShellMobileMenu()
  // The drawer's height is the reader's choice and stays (cookie, like the other layout choices). It
  // is read after mount: the drawer is closed at the first paint, so nothing shifts or mismatches.
  const [rows, setRows] = useState(DEFAULT_PHONE_FOOTER_ROWS)
  useEffect(() => {
    const stored = readPhoneFooterRows()
    if (stored !== null) setRows(stored)
  }, [])
  const { style } = usePhoneFooterStyle()
  const footer = {
    surface,
    columns,
    lead,
    onOpenChange: onMenuOpenChange,
    rows,
    onRowsChange: (next: number) => {
      setRows(next)
      writePhoneFooterRows(next)
    },
    items: menu?.items ?? [],
    moreItems: menu?.moreItems ?? [],
    onSearch: menu ? () => menu.openSearch() : undefined,
    labels: {
      region: label ?? t('footerMenu.region'),
      menu: t('footerMenu.menu'),
      close: t('footerMenu.close'),
      drawer: t('footerMenu.drawer'),
      search: t('footerMenu.search'),
      noMatch: t('footerMenu.noMatch'),
      searchAll: t('footerMenu.searchAll'),
      next: t('footerMenu.next'),
      back: t('footerMenu.back'),
      pages: t('footerMenu.pages'),
      pageOf: (page: number, total: number) => t('footerMenu.pageOf', { page, total }),
      resize: t('footerMenu.resize'),
      rowsOf: (count: number) => t('footerMenu.rowsOf', { rows: count }),
    },
  }
  return (
    <div className={styles.root} data-phone-footer="">
      {style === 'liquid' ? (
        <LiquidAppFooter footer={footer}>{children}</LiquidAppFooter>
      ) : (
        <PhoneFooter {...footer} pill={pill}>
          {children}
        </PhoneFooter>
      )}
    </div>
  )
}
