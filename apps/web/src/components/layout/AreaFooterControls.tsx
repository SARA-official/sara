'use client'

import Link from 'next/link'

import { PhoneFooterAction } from '@/design-system'
import type { IconName } from '@/design-system'

export interface AreaFooterEntry {
  area: string
  href: string
  icon: IconName
  label: string
  /** The area the reader is in. */
  active: boolean
}

/**
 * What every route without a footer of its own puts into the app's phone footer (`AppFooter`, `pill`):
 * the three main areas (the tab bar's Today, Work and Relations) as the pill's cells, one link each.
 * SARA is the footer's `lead` (`ChatFooterLead`), the menu button the canonical footer's; Chat and
 * everything else are in its drawer.
 */
export function AreaFooterControls({ areas }: { areas: readonly AreaFooterEntry[] }) {
  return (
    <>
      {areas.map((entry) => (
        <PhoneFooterAction
          key={entry.area}
          as={Link}
          href={entry.href}
          icon={entry.icon}
          label={entry.label}
          aria-current={entry.active ? 'page' : undefined}
          data-area={entry.area}
        />
      ))}
    </>
  )
}
