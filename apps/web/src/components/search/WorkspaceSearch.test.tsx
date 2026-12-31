import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import navigation from '../../../messages/de/navigation.json'
import { WorkspaceSearch } from './WorkspaceSearch'

const mocks = vi.hoisted(() => ({ search: vi.fn(), push: vi.fn() }))
vi.mock('@/lib/api/search', () => ({ semanticSearch: mocks.search }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }))
vi.mock('next-intl', () => ({
  useTranslations: () => (key: keyof typeof navigation.search, values?: { count: number }) =>
    navigation.search[key].replace('{count}', String(values?.count ?? '')),
}))

describe('global menu search content', () => {
  beforeEach(() => vi.clearAllMocks())
  it('submits the typed query once, exposes selected results and hands the literal question to chat', async () => {
    mocks.search.mockResolvedValue({
      results: [
        {
          fragment: { id: 'internal-id', content: 'Ormavo: vollständiger Wissenstext' },
          similarity: 0.8,
        },
      ],
      total: 1,
    })
    const onNavigate = vi.fn()
    render(<WorkspaceSearch onNavigate={onNavigate} />)
    const input = screen.getByRole('searchbox', { name: 'Suche' })
    expect(input).toHaveFocus()
    expect(mocks.search).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'Ormavo' } })
    fireEvent.submit(screen.getByRole('search'))
    expect(await screen.findByText('Ormavo: vollständiger Wissenstext')).toBeInTheDocument()
    expect(mocks.search).toHaveBeenCalledTimes(1)
    expect(mocks.search).toHaveBeenCalledWith({ query: 'Ormavo', limit: 20, threshold: 0.7 })
    expect(screen.getByText(navigation.search.scope)).toBeInTheDocument()
    expect(screen.queryByText('internal-id')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Im Chat fragen' }))
    expect(mocks.push).toHaveBeenCalledWith('/chat?prompt=Ormavo&submit=1')
    expect(onNavigate).toHaveBeenCalledOnce()
  })
  it('distinguishes a real search failure from a measured empty result and permits retry', async () => {
    mocks.search.mockRejectedValueOnce(new Error('private provider detail'))
    mocks.search.mockResolvedValueOnce({ results: [], total: 0 })
    render(<WorkspaceSearch />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Ormavo' } })
    fireEvent.submit(screen.getByRole('search'))
    expect(await screen.findByRole('alert')).toHaveTextContent(navigation.search.error)
    expect(screen.queryByText(navigation.search.empty)).not.toBeInTheDocument()
    expect(screen.queryByText('private provider detail')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Suchen' })).toBeEnabled())
    fireEvent.submit(screen.getByRole('search'))
    expect(await screen.findByText(navigation.search.empty)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
