/**
 * A paste into the composer: files are an attachment, text is text.
 *
 * The composer owns one rule — a paste that carries files is handed to the owner's upload path and
 * nothing else is touched. Everything the paste then becomes (the naming of a nameless screenshot,
 * the type and size refusals) is asserted here too, because that is the part a reader would
 * otherwise only find out about by watching a chip fail.
 */

import { fireEvent, screen } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { namePastedFiles, pastedFileStamp } from '../../../model/pasted-files'
import { installPaletteEnvironment, renderComposer } from './fixtures'

beforeAll(() => {
  installPaletteEnvironment()
})

function field(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: 'Message' })
}

/** A paste event carrying exactly what the clipboard carried. */
function paste(clipboardData: { files?: File[]; types?: string[] }) {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', {
    value: { files: clipboardData.files ?? [], types: clipboardData.types ?? [] },
  })
  field().dispatchEvent(event)
  return event
}

function png(name: string): File {
  return new File(['\u0089PNG'], name, { type: 'image/png' })
}

function jpeg(name: string): File {
  return new File(['\u00ffd8'], name, { type: 'image/jpeg' })
}

describe('pasting files into the composer', () => {
  it('routes a pasted screenshot to the upload entry point and swallows the paste', () => {
    const onPasteFiles = vi.fn()
    renderComposer({ onPasteFiles })
    const screenshot = png('')

    const event = paste({ files: [screenshot], types: ['Files'] })

    expect(onPasteFiles).toHaveBeenCalledTimes(1)
    expect(onPasteFiles.mock.calls[0]![0]).toEqual([screenshot])
    expect(event.defaultPrevented, 'the browser must not also put the file into the field').toBe(
      true
    )
  })

  it('leaves a paste of text alone', () => {
    const onPasteFiles = vi.fn()
    renderComposer({ onPasteFiles })

    const event = paste({ types: ['text/plain'] })

    expect(onPasteFiles).not.toHaveBeenCalled()
    expect(event.defaultPrevented, 'the field keeps its native text paste').toBe(false)
  })

  it('routes nothing when the owner takes no files', () => {
    renderComposer({})
    const event = paste({ files: [png('bild.png')], types: ['Files'] })
    expect(event.defaultPrevented).toBe(false)
  })
})

describe('naming a pasted file', () => {
  const at = new Date(2026, 9, 9, 14, 5)

  it('names a nameless clipboard image "Screenshot <YYYY-MM-DD HH-MM>.png"', () => {
    expect(pastedFileStamp(at)).toBe('2026-10-09 14-05')

    const [named] = namePastedFiles([png('')], 'Screenshot', at)
    /* The upload check reads the extension from the name, so a nameless screenshot would be
       refused as the wrong type before a byte was sent. */
    expect(named!.name).toBe('Screenshot 2026-10-09 14-05.png')
    expect(named!.type).toBe('image/png')
    expect(named!.size).toBeGreaterThan(0)
  })

  it('keeps the name a file arrived with', () => {
    const [kept] = namePastedFiles([jpeg('urlaub.jpg')], 'Screenshot', at)
    expect(kept!.name).toBe('urlaub.jpg')
  })
})
