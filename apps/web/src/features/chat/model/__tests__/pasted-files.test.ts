/**
 * D6 of the Demo QA: Chrome hands a pasted screenshot over as "image.png", a name the clipboard
 * invented, and the old rule kept it — the attachment then read "image.png" in the chip and the
 * DAM. A name the reader's system chose must stay; a name nobody chose gets the stamp.
 */
import { describe, expect, it } from 'vitest'
import { namePastedFiles, pastedFileStamp } from '../pasted-files'

const AT = new Date(2026, 9, 10, 14, 5)
const LABEL = 'Screenshot'

const file = (name: string, type: string) => new File([new Blob(['x'])], name, { type })

describe('namePastedFiles', () => {
  it('names a file the clipboard sent without any name', () => {
    const [named] = namePastedFiles([file('', 'image/png')], LABEL, AT)
    expect(named?.name).toBe(`Screenshot ${pastedFileStamp(AT)}.png`)
  })

  it('names the generic clipboard names a browser invents for a pasted screenshot', () => {
    for (const generic of ['image.png', 'image.jpg', 'IMAGE.PNG', 'blob']) {
      const [named] = namePastedFiles([file(generic, 'image/png')], LABEL, AT)
      expect(named?.name, generic).toBe(`Screenshot ${pastedFileStamp(AT)}.png`)
    }
  })

  it('keeps a name the reader\'s system chose', () => {
    const chosen = 'Bildschirmfoto 2026-10-10 um 10.30.00.png'
    const [named] = namePastedFiles([file(chosen, 'image/png')], LABEL, AT)
    expect(named?.name).toBe(chosen)
  })

  it('keeps a dragged file of any type untouched', () => {
    const [named] = namePastedFiles([file('bericht.pdf', 'application/pdf')], LABEL, AT)
    expect(named?.name).toBe('bericht.pdf')
  })

  it('keeps the bytes and type of the pasted file while naming it', () => {
    const source = file('image.png', 'image/png')
    const [named] = namePastedFiles([source], LABEL, AT)
    expect(named?.type).toBe('image/png')
    expect(named?.size).toBe(source.size)
  })
})
