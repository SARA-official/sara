import * as React from 'react'
import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import {
  ReaderGivenNameContext,
  resolveProfileGivenName,
  resolveReaderDisplayName,
  resolveReaderGivenName,
  useReaderGivenName,
} from '../reader-name'

describe('useReaderGivenName', () => {
  const staleIdentity = {
    email: 'erika.muster@example.invalid',
    user_metadata: { full_name: 'Preview Admin' },
  }

  it('keeps the metadata fallback for a genuinely shell-less mount', () => {
    expect(renderHook(() => useReaderGivenName(staleIdentity)).result.current).toBe('Preview')
  })

  it('does not expose stale metadata while the mounted shell profile is pending', () => {
    const wrapper = ({ children }: React.PropsWithChildren) =>
      React.createElement(ReaderGivenNameContext.Provider, { value: null }, children)

    expect(
      renderHook(() => useReaderGivenName(staleIdentity), { wrapper }).result.current
    ).toBeNull()
  })

  it('uses the authoritative name published by the mounted shell', () => {
    const wrapper = ({ children }: React.PropsWithChildren) =>
      React.createElement(ReaderGivenNameContext.Provider, { value: 'Erika' }, children)

    expect(renderHook(() => useReaderGivenName(staleIdentity), { wrapper }).result.current).toBe(
      'Erika'
    )
  })
})

describe('resolveReaderGivenName', () => {
  it('takes the first word of the full name the session carries', () => {
    expect(resolveReaderGivenName({ user_metadata: { full_name: 'Erika Muster' } })).toBe(
      'Erika'
    )
  })

  it('falls back to the display name, and to nothing after that', () => {
    expect(resolveReaderGivenName({ user_metadata: { display_name: 'Erika Muster' } })).toBe('Erika')
    expect(resolveReaderGivenName({ user_metadata: {} })).toBeNull()
    expect(resolveReaderGivenName(null)).toBeNull()
    expect(resolveReaderGivenName(undefined)).toBeNull()
  })

  it('never greets a reader by their login', () => {
    // The email is the one identifier every session has, which is exactly why it is not a name.
    expect(
      resolveReaderGivenName({
        user_metadata: { email: 'erika.muster@example.invalid' },
      } as { user_metadata: Record<string, unknown> })
    ).toBeNull()
  })

  it('rejects a metadata name that is only the login word', () => {
    // Owner feedback round 2: an `office@…` account was greeted as "office", because the signup
    // metadata carried the login local part as if it were a name. It is not one.
    expect(
      resolveReaderGivenName({
        email: 'office@example.invalid',
        user_metadata: { full_name: 'office' },
      })
    ).toBeNull()
    expect(
      resolveReaderGivenName({
        email: 'Office@example.invalid',
        user_metadata: { full_name: 'OFFICE', display_name: 'Erika Muster' },
      })
    ).toBe('Erika')
    // The guard reads the whole field, not its first word, so a real name that merely starts with
    // the login survives — otherwise every `erika@…` account would lose the name "Erika".
    expect(
      resolveReaderGivenName({
        email: 'erika@example.invalid',
        user_metadata: { full_name: 'Erika Muster' },
      })
    ).toBe('Erika')
  })

  it('treats blank and non-string metadata as no name at all', () => {
    expect(resolveReaderGivenName({ user_metadata: { full_name: '   ' } })).toBeNull()
    expect(resolveReaderGivenName({ user_metadata: { full_name: 42 } })).toBeNull()
    expect(
      resolveReaderGivenName({ user_metadata: { full_name: null, display_name: 'Erika' } })
    ).toBe('Erika')
  })

  it('returns the name exactly as it was written', () => {
    expect(resolveReaderGivenName({ user_metadata: { full_name: '  erika  muster ' } })).toBe(
      'erika'
    )
    expect(resolveReaderGivenName({ user_metadata: { full_name: 'Ann-Sofie Müller' } })).toBe(
      'Ann-Sofie'
    )
  })
})

describe('resolveProfileGivenName', () => {
  it('prefers the structured first name over any other profile field', () => {
    expect(
      resolveProfileGivenName({
        first_name: 'Erika',
        last_name: 'Muster',
        display_name: 'SARA Office',
        full_name: 'SARA Office',
      })
    ).toBe('Erika')
  })

  it('honours a first name even when it matches the login', () => {
    // `first_name` is a field the reader typed, not one core synthesised from an address.
    expect(resolveProfileGivenName({ first_name: 'office' }, 'office@example.invalid')).toBe('office')
  })

  it('rejects the login-derived default core synthesises for a missing profile', () => {
    // `defaultUserProfile` sets full_name = display_name = email.split('@')[0].
    expect(
      resolveProfileGivenName(
        { display_name: 'office', full_name: 'office', email: 'office@example.invalid' },
        null
      )
    ).toBeNull()
  })

  it('falls through display name to full name, and to nothing without a profile', () => {
    expect(resolveProfileGivenName({ display_name: 'Erika Muster' })).toBe('Erika')
    expect(resolveProfileGivenName({ full_name: 'Mara Beispiel' })).toBe('Mara')
    expect(resolveProfileGivenName({})).toBeNull()
    expect(resolveProfileGivenName(null)).toBeNull()
  })
})

describe('resolveReaderDisplayName', () => {
  it('names the reader whole rather than by first word', () => {
    expect(
      resolveReaderDisplayName({ first_name: 'Erika', last_name: 'Muster' }, { email: 'person@example.invalid' })
    ).toBe('Erika Muster')
    expect(resolveReaderDisplayName({ display_name: 'Erika Muster' }, null)).toBe('Erika Muster')
  })

  it('prefers the profile over stale session metadata', () => {
    expect(
      resolveReaderDisplayName(
        { first_name: 'Erika' },
        { email: 'office@example.invalid', user_metadata: { full_name: 'office' } }
      )
    ).toBe('Erika')
  })

  it('falls back to the session metadata when the profile carries nothing usable', () => {
    expect(
      resolveReaderDisplayName(null, {
        email: 'erika@example.invalid',
        user_metadata: { full_name: 'Erika Muster' },
      })
    ).toBe('Erika Muster')
  })

  it('returns null rather than a login word, so the caller can choose its own fallback', () => {
    expect(
      resolveReaderDisplayName(
        { display_name: 'office', full_name: 'office' },
        { email: 'office@example.invalid', user_metadata: { full_name: 'office' } }
      )
    ).toBeNull()
  })
})
