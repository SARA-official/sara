/**
 * The field is in the server's HTML, so a reader types into it before React is there. These run a
 * real server render and a real hydration of the real composer.
 */
import { act, StrictMode, useState } from 'react'
import { hydrateRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TodayComposer } from '@/features/today/components/TodayComposer'

import { Composer } from '../Composer'
import { composerProps, installPaletteEnvironment, TEST_MESSAGES } from './fixtures'

let root: Root | null = null
let host: HTMLDivElement
const owner = { values: {} as Record<string, string>, add: () => {} }
const focusReported = vi.fn()
const complaints: string[] = []

function Owned({ name }: { name: string }) {
  const [value, setValue] = useState('')
  owner.values[name] = value
  return <Composer {...composerProps({ value, onChange: setValue, onFocusChange: focusReported })} />
}

function Page() {
  const [second, setSecond] = useState(false)
  owner.add = () => setSecond(true)
  return <><Owned name="first" />{second ? <Owned name="second" /> : null}</>
}

const inApp = (ui: React.ReactElement) => (
  <NextIntlClientProvider locale="en" messages={TEST_MESSAGES} timeZone="Europe/Berlin">{ui}</NextIntlClientProvider>
)
const field = () => host.querySelector('textarea') as HTMLTextAreaElement
/** What a browser does on its own: the text, the cursor and the focus, and nobody hears of it. */
function typeUnheard(text: string, start = text.length, end = start) {
  field().focus()
  field().value = text
  field().setSelectionRange(start, end)
}
async function hydrate(ui: React.ReactElement) {
  await act(async () => { root = hydrateRoot(host, inApp(ui)) })
}

beforeEach(() => {
  installPaletteEnvironment()
  owner.values = {}
  focusReported.mockReset()
  complaints.length = 0
  // The test's React 18 warns about every layout effect in a server render; the app's React does not.
  vi.spyOn(console, 'error').mockImplementation((message) => {
    if (!String(message).includes('useLayoutEffect does nothing on the server')) complaints.push(String(message))
  })
  host = document.body.appendChild(document.createElement('div'))
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  expect(complaints).toEqual([])
})

describe('text typed before React takes the field over', () => {
  it.each([['plain', <Page key="page" />], ['strict mode', <StrictMode key="strict"><Page /></StrictMode>]])(
    'stays, with cursor, marked text and focus, and is the draft (%s)', async (_name, ui) => {
      host.innerHTML = renderToString(inApp(ui))
      const before = field()
      typeUnheard('Hello world', 6, 11)
      await hydrate(ui)

      expect(field()).toBe(before)
      expect(field()).toHaveValue('Hello world')
      expect([field().selectionStart, field().selectionEnd]).toEqual([6, 11])
      expect(field()).toHaveFocus()
      expect(owner.values.first).toBe('Hello world')

      fireEvent.change(field(), { target: { value: 'Hello you' } })
      expect(owner.values.first).toBe('Hello you')
    })

  it('never gets into a composer that is mounted later', async () => {
    host.innerHTML = renderToString(inApp(<Page />))
    typeUnheard('Hello')
    await hydrate(<Page />)
    await act(async () => owner.add())

    expect([...host.querySelectorAll('textarea')].map((each) => each.value)).toEqual(['Hello', ''])
    expect(owner.values).toEqual({ first: 'Hello', second: '' })
  })

  it('stays in the field of Today instead of leaving with an open companion', async () => {
    const onHandOver = vi.fn()
    const today = <TodayComposer onHandOver={onHandOver} onOpenCompanion={() => {}} />
    host.innerHTML = renderToString(inApp(today))
    typeUnheard('Hello')
    await hydrate(today)

    expect(field()).toHaveValue('Hello')
    expect(onHandOver).not.toHaveBeenCalled()
  })

  it('is only what was typed on this page: the browser may not refill the field on the way back', () => {
    host.innerHTML = renderToString(inApp(<Page />))
    expect(field().form?.getAttribute('autocomplete')).toBe('off')
    // On the field itself Safari ignores it, and Android takes the word suggestions away.
    expect(field().hasAttribute('autocomplete')).toBe(false)
  })

  it('leaves an untouched field as it is', async () => {
    host.innerHTML = renderToString(inApp(<Page />))
    await hydrate(<Page />)
    expect(owner.values.first).toBe('')
    expect(focusReported).not.toHaveBeenCalled()
  })
})
