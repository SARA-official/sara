import { directReadWave } from '../read-adapters/directReadWave'
import { describe, expect, it, vi } from 'vitest'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  readEmailReferenceMailboxFacts,
  withEmailMailboxFactsScope,
  withEmailReferenceReadBatch,
} from './EmailReferenceReadBatch'

const owner = {}
const actor = (userId: string) => ({ tenantId: 'tenant-1', userId, tenantRole: 'member', isPlatformAdmin: false })

describe('withEmailMailboxFactsScope', () => {
  it('reads one distinct mailbox scope once per scope, concurrently and sequentially', async () => {
    const read = vi.fn(async () => ({ readable: true }))
    await withEmailMailboxFactsScope(async () => {
      await Promise.all([
        readEmailReferenceMailboxFacts(owner, 'k', read),
        readEmailReferenceMailboxFacts(owner, 'k', read),
      ])
      await readEmailReferenceMailboxFacts(owner, 'k', read)
    })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('keeps different keys (accounts, ownedOnly) and different owners separate', async () => {
    const read = vi.fn(async () => ({}))
    await withEmailMailboxFactsScope(async () => {
      await readEmailReferenceMailboxFacts(owner, 'a', read)
      await readEmailReferenceMailboxFacts(owner, 'b', read)
      await readEmailReferenceMailboxFacts({}, 'a', read)
    })
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('never shares facts between acting users or tenants (foreign mailbox stays a separate read)', async () => {
    const read = vi.fn(async () => ({}))
    await withEmailMailboxFactsScope(async () => {
      await runWithDatabaseTenantContext(actor('user-own'), () => readEmailReferenceMailboxFacts(owner, 'k', read))
      await runWithDatabaseTenantContext(actor('user-foreign'), () => readEmailReferenceMailboxFacts(owner, 'k', read))
      await runWithDatabaseTenantContext({ ...actor('user-own'), tenantId: 'tenant-2' }, () => readEmailReferenceMailboxFacts(owner, 'k', read))
      await runWithDatabaseTenantContext(actor('user-own'), () => readEmailReferenceMailboxFacts(owner, 'k', read))
    })
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('reads every time outside a scope, and a revoked access is seen by the next scope', async () => {
    let active = true
    const read = vi.fn(async () => ({ active }))
    expect(await readEmailReferenceMailboxFacts(owner, 'k', read)).toEqual({ active: true })
    expect(await readEmailReferenceMailboxFacts(owner, 'k', read)).toEqual({ active: true })
    expect(read).toHaveBeenCalledTimes(2)
    await withEmailMailboxFactsScope(() => readEmailReferenceMailboxFacts(owner, 'k', read))
    active = false
    const next = await withEmailMailboxFactsScope(() => readEmailReferenceMailboxFacts(owner, 'k', read))
    expect(next).toEqual({ active: false })
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('an enclosing scope keeps serving a reference batch inside it', async () => {
    const read = vi.fn(async () => ({}))
    await withEmailMailboxFactsScope(async () => {
      await readEmailReferenceMailboxFacts(owner, 'k', read)
      await withEmailReferenceReadBatch('detail', ['email_message:1'], () => readEmailReferenceMailboxFacts(owner, 'k', read))
      await withEmailMailboxFactsScope(() => readEmailReferenceMailboxFacts(owner, 'k', read))
    })
    expect(read).toHaveBeenCalledTimes(1)
  })

})

it('shares overlapping mailbox facts across mail steps but observes withdrawal at the next step', async () => {
  const read = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false)
  const step = () => withEmailMailboxFactsScope(() => readEmailReferenceMailboxFacts(owner, 'same', read))
  await directReadWave.run(new WeakMap(), async () => {
    expect(await Promise.all([step(), step()])).toEqual([true, true])
    expect(read).toHaveBeenCalledOnce()
    expect(await step()).toBe(false)
    expect(read).toHaveBeenCalledTimes(2)
  })
})
