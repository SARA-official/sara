import { describe, expect, it } from 'vitest'

import { resolveAreaCrumb } from './ShellNavigationContext'

const product = { label: 'SARA', href: '/' }

describe('resolveAreaCrumb', () => {
  it('places a route that is its area namesake under the product, never "Arbeit / Arbeit"', () => {
    expect(resolveAreaCrumb({ label: 'Arbeit', href: '/work' }, 'Arbeit', product)).toEqual(product)
  })

  it('keeps the area when it adds something the title does not say', () => {
    const area = { label: 'Arbeit', href: '/work' }
    expect(resolveAreaCrumb(area, 'Ansichten', product)).toEqual(area)
  })

  it('compares as rendered, ignoring case only', () => {
    expect(resolveAreaCrumb({ label: 'work', href: '/work' }, 'Work', product)).toEqual(product)
    expect(resolveAreaCrumb({ label: 'Notizen', href: '/notes' }, 'Notízen', product).label).toBe(
      'Notizen'
    )
  })

  it('uses the product for a route without an area', () => {
    expect(resolveAreaCrumb(null, 'Einstellungen', product)).toEqual(product)
  })
})
