import { act, fireEvent, render, screen } from '@testing-library/react'
import { startTransition, Suspense, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { OpeningMark, useRecordOpen } from './record-open'

const router = vi.hoisted(() => ({ push: (_href: string) => {} }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

describe('useRecordOpen', () => {
  it('marks the clicked row until the record page takes the place of the list', async () => {
    let ready = false
    let arrive: () => void = () => {}
    const loading = new Promise<void>((resolve) => {
      arrive = () => {
        ready = true
        resolve()
      }
    })
    function Record() {
      if (!ready) throw loading
      return <p>the record</p>
    }
    function List() {
      const { open, opening } = useRecordOpen()
      return (
        <ul>
          {['one', 'two'].map((id) => (
            <li key={id} aria-busy={opening === id || undefined}>
              <button type="button" onClick={() => open(`/things/${id}`, id)}>
                {id}
              </button>
              {opening === id ? <OpeningMark /> : null}
            </li>
          ))}
        </ul>
      )
    }
    function App() {
      const [path, setPath] = useState('/things')
      // The router changes the page in a transition, as Next does.
      router.push = (href) => startTransition(() => setPath(href))
      return (
        <Suspense fallback={<p>blank</p>}>{path === '/things' ? <List /> : <Record />}</Suspense>
      )
    }
    render(<App />)
    expect(screen.queryByRole('status')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'two' }))
    expect(screen.getByRole('status', { name: 'opening' })).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')[1]).toHaveAttribute('aria-busy', 'true')
    expect(screen.getAllByRole('listitem')[0]).not.toHaveAttribute('aria-busy')

    await act(async () => arrive())
    expect(await screen.findByText('the record')).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()
  })
})
