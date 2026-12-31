import { fireEvent, screen } from '@testing-library/react'

/** Opens a canonical Select with the keyboard and picks the option with this label. */
export function chooseOption(trigger: HTMLElement, label: string) {
  // jsdom has neither; the Radix list calls both while it opens and while an option is pressed.
  HTMLElement.prototype.scrollIntoView ??= () => {}
  HTMLElement.prototype.hasPointerCapture ??= () => false
  trigger.focus()
  fireEvent.keyDown(trigger, { key: 'Enter' })
  fireEvent.click(screen.getByRole('option', { name: label }))
}
