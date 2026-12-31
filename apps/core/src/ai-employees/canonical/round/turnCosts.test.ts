import { expect, it, vi } from 'vitest'
import { createTurnCosts } from './turnCosts'

const turn = () => new Promise<void>(resolve => { setImmediate(resolve) })

function judgment(costs: ReturnType<typeof createTurnCosts>, book: () => Promise<void>) {
  costs.settling(costs.beforeSettlement().then(book))
}

it('books costs only when no knowledge read is running any more', async () => {
  const costs = createTurnCosts(), book = vi.fn(async () => {})
  const release: (() => void)[] = []
  const read = costs.whileReading((page: string) => new Promise<string>(resolve => { release.push(() => resolve(page)) }))
  const pages = [read('one'), read('two')]
  judgment(costs, book)
  release[0]!()
  expect(await pages[0]).toBe('one')
  await turn()
  expect(book).not.toHaveBeenCalled()
  release[1]!()
  expect(await pages[1]).toBe('two')
  await turn()
  expect(book).toHaveBeenCalledOnce()
  judgment(costs, book)
  await turn()
  expect(book).toHaveBeenCalledTimes(2)
})

it.each(['fails', 'never ends'])('books every open cost before the turn ends when a read %s', async mode => {
  const costs = createTurnCosts()
  let booked = 0
  const read = costs.whileReading(() => mode === 'fails' ? Promise.reject(new Error('stopped')) : new Promise<never>(() => {}))
  const page = read()
  void page.catch(() => {})
  for (let i = 0; i < 12; i++) judgment(costs, async () => { await turn(); booked++ })
  // One booking that fails must not hide the others or fail the turn. Its open reservation stays for recovery.
  judgment(costs, async () => { throw new Error('settlement failed') })
  await costs.settled()
  expect(booked).toBe(12)
  // A judgment that ends after the stop books at once.
  judgment(costs, async () => { booked++ })
  await costs.settled()
  expect(booked).toBe(13)
})
