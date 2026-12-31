import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { CalDavError, CardDavClient, type CardDavAddressBook, type CardDavCard } from './CardDavClient'
import { readVCard, type VCardContact } from './vcard'
import { integrationAccountService, type IntegrationAccountRecord } from './IntegrationAccountService'

export interface CardDavSyncResult {
  success: boolean
  synced_count: number
  created: number
  updated: number
  deleted: number
  skipped: number
  fetched: number
  errors: string[]
  code?: string
}

export interface CardDavSyncHooks {
  /** Write one person into the canonical external contact and its contact points. */
  upsert(input: { sourceObjectId: string; etag: string | null; contact: VCardContact;
    raw: { href: string; book: string; vcard: string } }): Promise<'created' | 'updated'>
}

interface BookCursor { sync_token?: string; ctag?: string }

const record = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}

/** Apple moves collections between shard hosts, so identity there is the path alone. */
const identity = (client: CardDavClient, url: string): string => client.apple ? new URL(url).pathname : url

export class CardDavContactSync {
  private readonly db = getDatabase()
  constructor(private readonly hooks: CardDavSyncHooks) {}

  async sync(input: { tenantId: string; userId: string; account: IntegrationAccountRecord;
    syncRunId: string; client: CardDavClient }): Promise<CardDavSyncResult> {
    const { tenantId, userId, account, syncRunId, client } = input
    if (account.tenant_id !== tenantId || account.user_id !== userId || account.provider !== 'caldav') {
      throw new CalDavError('CALDAV_ACCOUNT_SCOPE_INVALID')
    }
    const result: CardDavSyncResult = { success: true, synced_count: 0, created: 0, updated: 0, deleted: 0,
      skipped: 0, fetched: 0, errors: [] }
    const books = await client.discoverAddressBooks()
    const previous = record(record(account.delta_cursor?.contacts).books)
    const next: Record<string, BookCursor> = {}
    const syncItems = integrationAccountService.createSyncItemBatch(syncRunId)
    const own = () => this.db.selectFrom('external_contact')
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('source_provider', '=', 'caldav')
      .where('source_account_id', '=', account.id).where('deleted_at', 'is', null)
    const tombstone = async (sourceObjectIds: string[]) => {
      for (let at = 0; at < sourceObjectIds.length; at += 500) {
        const rows = await this.db.updateTable('external_contact')
          .set({ deleted_at: new Date(), sync_state: 'tombstoned', updated_at: new Date() })
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('source_provider', '=', 'caldav')
          .where('source_account_id', '=', account.id).where('deleted_at', 'is', null)
          .where('source_object_id', 'in', sourceObjectIds.slice(at, at + 500))
          .returning('source_object_id').execute()
        for (const row of rows) syncItems.add('external_contact', row.source_object_id, 'delete')
        result.deleted += rows.length
      }
    }
    const fail = (sourceObjectId: string, code: string) => {
      result.success = false
      result.code = code
      result.errors.push(code)
      syncItems.add('external_contact', sourceObjectId, 'error', { code })
    }

    const syncBook = async (book: CardDavAddressBook, bookKey: string) => {
      const cursor = record(previous[bookKey]) as BookCursor
      const stored = new Map((await own().select(['source_object_id', 'source_etag'])
        .where(sql<boolean>`raw->>'book' = ${bookKey}`).execute())
        .map(row => [row.source_object_id, row.source_etag]))
      const unchanged = (card: { url: string; etag: string | null }) =>
        card.etag !== null && stored.get(identity(client, card.url)) === card.etag

      let delta: Awaited<ReturnType<CardDavClient['syncBook']>> | undefined
      if (cursor.sync_token) {
        try { delta = await client.syncBook(book.url, cursor.sync_token) }
        catch (error) {
          if (!(error instanceof CalDavError) || !['CALDAV_SYNC_TOKEN_INVALID', 'CALDAV_SYNC_UNSUPPORTED'].includes(error.code)) throw error
        }
      }
      let changed: { url: string; etag: string | null }[] = []
      let removed: string[] = []
      if (delta) {
        changed = delta.changed.filter(card => !unchanged(card))
        removed = delta.deletedUrls.map(url => identity(client, url))
      } else if (cursor.sync_token || !cursor.ctag || cursor.ctag !== book.ctag) {
        // First read, expired token, or a server without sync-collection: compare the whole inventory.
        const inventory = await client.listCards(book.url)
        const present = new Set(inventory.map(card => identity(client, card.url)))
        changed = inventory.filter(card => !unchanged(card))
        removed = [...stored.keys()].filter(id => !present.has(id))
      }

      let complete = true
      const etags = new Map(changed.map(card => [identity(client, card.url), card.etag]))
      for await (const page of client.readCards(book.url, changed.map(card => card.url))) {
        const returned = new Map<string, CardDavCard>(page.cards.map(card => [identity(client, card.url), card]))
        const groups: string[] = []
        for (const url of page.requested) {
          const sourceObjectId = identity(client, url)
          const card = returned.get(sourceObjectId)
          if (!card) { complete = false; fail(sourceObjectId, 'CALDAV_OBJECT_DATA_MISSING'); continue }
          result.fetched += 1
          try {
            const contact = readVCard(card.data)
            if (contact.isGroup) { groups.push(sourceObjectId); result.skipped += 1; continue }
            const action = await this.hooks.upsert({ sourceObjectId,
              etag: card.etag ?? etags.get(sourceObjectId) ?? null, contact,
              raw: { href: card.url, book: bookKey, vcard: contact.stored } })
            result[action] += 1
            syncItems.add('external_contact', sourceObjectId, 'upsert')
          } catch {
            // Never the card or the database message: both can carry personal data.
            complete = false
            fail(sourceObjectId, 'CARDDAV_CONTACT_FAILED')
          }
        }
        await tombstone(groups)
        await syncItems.flush()
      }
      await tombstone(removed)
      await syncItems.flush()
      // A book with a failed card keeps its old position, so the next run reads that card again.
      next[bookKey] = complete
        ? { sync_token: delta?.syncToken ?? book.syncToken, ctag: book.ctag }
        : cursor
    }

    const keys = new Set<string>()
    for (const book of books) {
      const bookKey = identity(client, book.url)
      keys.add(bookKey)
      try { await syncBook(book, bookKey) }
      catch (error) {
        next[bookKey] = record(previous[bookKey])
        fail(bookKey, error instanceof CalDavError ? error.code : 'CARDDAV_CONTACT_SYNC_FAILED')
        await syncItems.flush()
        if (error instanceof CalDavError && error.status === 401) break
      }
    }
    // Discovery was complete (it throws otherwise), so a book that is gone takes its contacts along.
    if (result.code !== 'CALDAV_AUTH_FAILED') {
      const gone = (await own().select(['source_object_id', sql<string | null>`raw->>'book'`.as('book')]).execute())
        .filter(row => !row.book || !keys.has(row.book)).map(row => row.source_object_id)
      await tombstone(gone)
      await syncItems.flush()
    }
    result.synced_count = result.created + result.updated + result.deleted
    await integrationAccountService.updateDeltaCursor(account, 'contacts', { books: next }, 'delta')
    return result
  }
}
