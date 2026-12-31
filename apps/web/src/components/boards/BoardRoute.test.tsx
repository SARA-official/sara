import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import { BoardListApiRequestError, readBoardPrimaryEntity } from '@/lib/api/boards'
import boards from '../../../messages/en/boards.json'

import { BoardRoute } from './BoardRoute'

vi.mock('@/lib/api/boards', async (original) => ({
  ...(await original<typeof import('@/lib/api/boards')>()),
  readBoardPrimaryEntity: vi.fn(),
  readBoardSettings: vi.fn(),
}))

const read = vi.mocked(readBoardPrimaryEntity)

/** Stands for the board screen, which starts the read the route listens to. */
function Screen() {
  const { isError } = useQuery({ queryKey: ['record-board-binding', 'b1'], queryFn: () => readBoardPrimaryEntity('b1') })
  return <p>{isError ? 'screen failed' : 'screen'}</p>
}

function renderRoute() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <NextIntlClientProvider locale="en" messages={{ boards }}>
        <BoardRoute boardId="b1"><Screen /></BoardRoute>
      </NextIntlClientProvider>
    </QueryClientProvider>
  )
}

describe('BoardRoute', () => {
  it('replaces the screen by one card when the board does not exist', async () => {
    read.mockRejectedValue(new BoardListApiRequestError('missing', 'not_found', 404))
    renderRoute()
    expect(await screen.findByText(boards.notFound.title)).toBeInTheDocument()
    expect(screen.queryByText(/^screen/)).toBeNull()
    expect(screen.getByRole('link', { name: boards.notFound.back })).toHaveAttribute('href', '/boards')
  })

  it('leaves every other failure to the screen, which offers another try', async () => {
    read.mockRejectedValue(new BoardListApiRequestError('down', 'server', 500))
    renderRoute()
    expect(await screen.findByText('screen failed')).toBeInTheDocument()
  })
})
