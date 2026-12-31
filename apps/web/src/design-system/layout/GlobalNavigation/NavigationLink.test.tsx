import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { NavigationLink } from './NavigationLink'

const nextLink = vi.hoisted(() => vi.fn())

vi.mock('next/link', () => ({
  default: ({ href, ...props }: React.ComponentPropsWithoutRef<'a'> & { href: string }) => {
    nextLink(href)
    return <a {...props} href={href} data-next-link="" />
  },
}))

describe('NavigationLink', () => {
  it('keeps every shell document destination on the shared client-navigation owner', () => {
    const sources = [
      'src/design-system/layout/GlobalNavigation/GlobalNavigation.tsx',
      'src/design-system/layout/GlobalNavigation/NavigationContextSection.tsx',
      'src/design-system/layout/MobileNavigation/MobileNavigation.tsx',
      'src/design-system/layout/TopHeader/TopHeader.tsx',
    ].map((file) => readFileSync(path.resolve(process.cwd(), file), 'utf8'))

    for (const source of sources) {
      expect(source).toContain('NavigationLink')
      expect(source).not.toMatch(/<(?:a)\b/)
      expect(source).not.toMatch(/(?:window|document)\.location/)
    }
  })

  it('routes internal destinations through Next Link without taking over anchor semantics', () => {
    render(
      <NavigationLink href="/tasks" target="_blank">
        Tasks
      </NavigationLink>
    )

    const link = screen.getByRole('link', { name: 'Tasks' })
    const modifiedClick = new MouseEvent('click', {
      bubbles: true,
      ctrlKey: true,
      cancelable: true,
    })
    fireEvent(link, modifiedClick)

    expect(nextLink).toHaveBeenCalledWith('/tasks')
    expect(link).toHaveAttribute('data-next-link')
    expect(link).toHaveAttribute('target', '_blank')
    expect(modifiedClick.defaultPrevented).toBe(false)
  })

  it.each([
    ['https://example.com', undefined],
    ['/report.csv', 'report.csv'],
  ])('leaves external/download destination %s as a native anchor', (href, download) => {
    render(
      <NavigationLink href={href} download={download}>
        Destination
      </NavigationLink>
    )

    expect(screen.getByRole('link', { name: 'Destination' })).not.toHaveAttribute('data-next-link')
    expect(nextLink).not.toHaveBeenCalledWith(href)
  })
})
