import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'
import navigation from '@/../messages/en/navigation.json'
import buttonStyles from '@/design-system/primitives/Button/Button.module.css'

import { NoteFormattingToolbar } from '../NoteFormattingToolbar'

const noop = () => undefined
const RESTING = {
  bold: false,
  italic: false,
  list: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  inlineCode: false,
  link: false,
}

/** The live toolbar with the state an editor would give back after a command. */
function Toolbar() {
  const [state, setState] = useState({ ...RESTING, bold: true })
  return (
    <NextIntlClientProvider locale="en" messages={{ navigation }}>
      <NoteFormattingToolbar
        visible
        headingToolbarValue="p"
        visualToolbarState={state}
        onApplyVisualBlock={noop}
        onRunVisualCommand={(command) => {
          if (command === 'bold' || command === 'italic') {
            setState((previous) => ({ ...previous, [command]: !previous[command] }))
          }
        }}
        onToggleUnorderedList={noop}
        onToggleOrderedList={noop}
        onToggleTaskList={noop}
        onToggleBlockquoteLines={noop}
        onToggleInlineCode={noop}
        onInsertCodeBlock={noop}
        onInsertHorizontalRule={noop}
        onEditVisualLink={noop}
        canUndo
        onUndo={noop}
        canRedo
        onRedo={noop}
      />
    </NextIntlClientProvider>
  )
}

function expectPressed(name: string, pressed: boolean) {
  const tool = screen.getByRole('button', { name })
  expect(tool).toHaveAttribute('aria-pressed', String(pressed))
  expect(tool).toHaveClass(pressed ? buttonStyles.variantNeutral : buttonStyles.variantGhost)
  expect(tool).not.toHaveClass(pressed ? buttonStyles.variantGhost : buttonStyles.variantNeutral)
}

describe('NoteFormattingToolbar', () => {
  it('shows and announces a pressed tool differently from the resting ones, and a click toggles it', () => {
    // The two looks are two classes; otherwise the assertions below would prove nothing.
    expect(buttonStyles.variantNeutral).toBeTruthy()
    expect(buttonStyles.variantNeutral).not.toBe(buttonStyles.variantGhost)

    render(<Toolbar />)

    expectPressed('Bold', true)
    for (const name of [
      'Italic',
      'List',
      'Numbered list',
      'Task list',
      'Blockquote',
      'Inline code',
      'Link',
    ]) {
      expectPressed(name, false)
    }

    fireEvent.click(screen.getByRole('button', { name: 'Italic' }))
    expectPressed('Italic', true)
    expectPressed('Bold', true)

    fireEvent.click(screen.getByRole('button', { name: 'Bold' }))
    expectPressed('Bold', false)
    expectPressed('Italic', true)
  })
})
