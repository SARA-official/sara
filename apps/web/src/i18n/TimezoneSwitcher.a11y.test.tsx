import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../test/a11y/axe'
import { expectAccessibleName, expectTargetSize, expectVisibleFocus } from '../../test/a11y/helpers'
import comboboxStyles from '../design-system/primitives/Combobox/Combobox.module.css'
import { TimezoneSwitcher } from './TimezoneSwitcher'

const state = vi.hoisted(() => ({
  cookie: null as string | null,
  device: 'America/New_York',
  persist: vi.fn(),
  refresh: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('next-intl', () => ({
  useTranslations: () => {
    const translate = (key: string) => key
    return translate
  },
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: state.refresh }) }))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  useToast: () => ({ toast: state.toast }),
}))
vi.mock('@/design-system/providers/AppearanceSynchronizer', () => ({
  updatePreferencesWithCanonicalAppearance: state.persist,
}))
vi.mock('@/lib/locale-cookie', () => ({
  clearTimezoneCookie: () => {
    state.cookie = null
  },
  readDeviceTimezone: () => state.device,
  readTimezoneCookie: () => state.cookie,
  writeTimezoneCookie: (timeZone: string) => {
    state.cookie = timeZone
  },
}))

interface IntlWithSupportedValues {
  supportedValuesOf: (key: string) => string[]
}

const source = 'src/design-system/primitives/Combobox/Combobox.module.css'

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  state.cookie = null
  vi.spyOn(Intl as unknown as IntlWithSupportedValues, 'supportedValuesOf').mockReturnValue([
    'America/New_York',
    'Europe/Vienna',
    'UTC',
  ])
})

describe('TimezoneSwitcher accessibility', () => {
  it('names the picker, describes it, and wires it to its listbox', async () => {
    const user = userEvent.setup()
    const { container } = render(<TimezoneSwitcher value="Europe/Vienna" />)

    const trigger = await screen.findByRole('combobox', { name: 'label' })
    await waitFor(() => expect(trigger).not.toBeDisabled())

    expectAccessibleName(trigger)
    // The 44x44 floor lives on the size class, not the base: `.trigger` owns appearance and the
    // size rung owns the box (3A.1). This picker takes the default `md` rung, and as a standalone
    // control it is one of the cases 0H rule 7 floors at 44x44 -- so pinning `.sizeMd` also pins
    // that this consumer keeps the 44px rung.
    expectTargetSize(trigger, {
      min: 44,
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.sizeMd', appliedClass: comboboxStyles.sizeMd },
    })
    expectVisibleFocus(trigger, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: source,
        selector: '.trigger:focus-visible',
        appliedClass: comboboxStyles.trigger,
      },
    })

    // The description and the resolved-zone line are both announced with the control.
    const describedBy = trigger.getAttribute('aria-describedby')
    expect(describedBy).toBe('interface-timezone-description interface-timezone-current')
    for (const id of describedBy!.split(' ')) {
      expect(document.getElementById(id)).toBeInTheDocument()
    }

    await user.click(trigger)
    const listbox = await screen.findByRole('listbox')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(trigger).toHaveAttribute('aria-controls', listbox.id)

    const input = screen.getByRole('combobox', { name: 'searchLabel' })
    input.focus()
    await user.keyboard('{ArrowDown}')
    const activeOptionId = input.getAttribute('aria-activedescendant')
    expect(activeOptionId).toBeTruthy()
    expect(document.getElementById(activeOptionId!)).toHaveAttribute('role', 'option')

    await expectNoAxeViolations(container)
  })
})
