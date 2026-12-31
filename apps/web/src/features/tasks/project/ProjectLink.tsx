'use client'

/**
 * A link inside the project: it changes the address in place and asks for no route, neither on the
 * tap nor ahead of time for each of the many numbers. A new tab, or a link followed from another
 * page, works as everywhere.
 */
import type { ComponentProps } from 'react'
import Link from 'next/link'

import { goToPlace } from './place'

interface ProjectLinkProps extends Omit<ComponentProps<typeof Link>, 'href' | 'prefetch' | 'onNavigate'> {
  href: string
  /** Opens the place another way than by this address, for example keeping the reader's filter. */
  onOpen?: () => void
}
export function ProjectLink({ href, onOpen, ...props }: ProjectLinkProps) {
  return (
    <Link
      {...props}
      href={href}
      onNavigate={(event) => {
        if (window.location.pathname !== '/tasks') return
        event.preventDefault()
        if (onOpen) onOpen()
        else goToPlace(href)
      }}
      prefetch={false}
      scroll={false}
    />
  )
}
