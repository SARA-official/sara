import type { KeyboardEvent } from 'react'

export function CleanFixture() {
  return <button type="button">Save</button>
}

export function MissingAccessibleNameFixture() {
  return <button type="button" />
}

export function ColorOnlyStatusFixture() {
  return <span style={{ color: 'red' }} />
}

export function SuppressedFocusFixture() {
  return (
    <button type="button" style={{ outline: 'none', boxShadow: 'none' }}>
      Save
    </button>
  )
}

export function KeyboardTrapFixture() {
  const trapTab = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') event.preventDefault()
  }

  return (
    <div role="dialog" aria-modal="true" aria-label="Blocked dialog" onKeyDown={trapTab}>
      <button type="button">Stay trapped</button>
    </div>
  )
}

export function EscapableDialogFixture() {
  const closeOnEscape = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') event.currentTarget.setAttribute('data-state', 'closed')
  }

  return (
    <div role="dialog" aria-modal="true" aria-label="Dismissible dialog" onKeyDown={closeOnEscape}>
      <button type="button">Closeable control</button>
    </div>
  )
}

export function InertCustomControlFixture() {
  return (
    <div role="button" tabIndex={0}>
      Save
    </div>
  )
}

export function KeyboardCustomControlFixture() {
  const activate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      event.currentTarget.click()
    }
  }

  return (
    <div role="button" tabIndex={0} onKeyDown={activate}>
      Save
    </div>
  )
}
