/**
 * Microsoft Graph Contacts API Service
 *
 * Handles Outlook contacts operations:
 * - List contacts
 * - Create, update, delete contacts
 * - Sync contacts to database with deduplication
 *
 * Reference: https://learn.microsoft.com/en-us/graph/api/resources/contact
 *
 * Created: 2026-02-06
 */

import { Client } from '@microsoft/microsoft-graph-client'
import { getDatabase } from '../config/database'
import { sql } from 'kysely'
import { ContactLifecycleService } from './contacts/lifecycle/service'

function createGraphClient(accessToken: string): Client {
  return Client.initWithMiddleware({
    authProvider: { getAccessToken: async () => accessToken },
  })
}

export interface Contact {
  id: string
  provider_contact_id: string
  email: string
  first_name?: string
  last_name?: string
  display_name?: string
  phone?: string
  mobile?: string
  company?: string
  job_title?: string
  notes?: string
  photo_url?: string
}

export interface SyncResult {
  success: boolean
  contacts_created: number
  contacts_updated: number
  contacts_skipped: number
  /** Skipped because the matched contact is trashed or merged away, or the address was deleted. */
  contacts_suppressed?: number
  errors: string[]
}

export class MicrosoftContactsService {
  /**
   * List all contacts
   *
   * @param accessToken - Valid access token
   * @param pageSize - Number of contacts to retrieve
   * @returns Array of contacts
   */
  async listContacts(accessToken: string, pageSize: number = 100): Promise<Contact[]> {
    try {
      console.log(`[MicrosoftContactsService] Listing contacts (max ${pageSize})...`)

      const client = createGraphClient(accessToken)

      const response = await client
        .api('/me/contacts')
        .top(pageSize)
        .select(
          'id,displayName,givenName,surname,emailAddresses,businessPhones,mobilePhone,companyName,jobTitle,personalNotes'
        )
        .orderby('displayName')
        .get()

      const contacts: Contact[] = []

      for (const item of response.value || []) {
        const contact = this.mapGraphContactToContact(item)
        if (contact.email) {
          contacts.push(contact)
        }
      }

      console.log(`[MicrosoftContactsService] Found ${contacts.length} contacts`)
      return contacts
    } catch (error) {
      console.error('[MicrosoftContactsService] Error listing contacts:', error)
      throw new Error('Failed to list contacts')
    }
  }

  /**
   * Get a single contact by ID
   *
   * @param accessToken - Valid access token
   * @param contactId - Contact ID
   * @returns Contact
   */
  async getContact(accessToken: string, contactId: string): Promise<Contact> {
    try {
      console.log(`[MicrosoftContactsService] Getting contact ${contactId}...`)

      const client = createGraphClient(accessToken)

      const item = await client.api(`/me/contacts/${contactId}`).get()

      return this.mapGraphContactToContact(item)
    } catch (error) {
      console.error('[MicrosoftContactsService] Error getting contact:', error)
      throw new Error('Failed to get contact')
    }
  }

  /**
   * Create a new contact
   *
   * @param accessToken - Valid access token
   * @param contact - Contact data
   * @returns Created contact
   */
  async createContact(accessToken: string, contact: Partial<Contact>): Promise<Contact> {
    try {
      console.log(
        `[MicrosoftContactsService] Creating contact: ${contact.display_name || contact.email}...`
      )

      const client = createGraphClient(accessToken)

      const graphContact = this.mapContactToGraphContact(contact)

      const created = await client.api('/me/contacts').post(graphContact)

      console.log(`[MicrosoftContactsService] Created contact with ID: ${created.id}`)
      return this.mapGraphContactToContact(created)
    } catch (error) {
      console.error('[MicrosoftContactsService] Error creating contact:', error)
      throw new Error('Failed to create contact')
    }
  }

  /**
   * Update an existing contact
   *
   * @param accessToken - Valid access token
   * @param contactId - Contact ID
   * @param contact - Updated contact data
   * @returns Updated contact
   */
  async updateContact(
    accessToken: string,
    contactId: string,
    contact: Partial<Contact>
  ): Promise<Contact> {
    try {
      console.log(`[MicrosoftContactsService] Updating contact ${contactId}...`)

      const client = createGraphClient(accessToken)

      const graphContact = this.mapContactToGraphContact(contact)

      const updated = await client.api(`/me/contacts/${contactId}`).patch(graphContact)

      console.log(`[MicrosoftContactsService] Updated contact ${contactId}`)
      return this.mapGraphContactToContact(updated)
    } catch (error) {
      console.error('[MicrosoftContactsService] Error updating contact:', error)
      throw new Error('Failed to update contact')
    }
  }

  /**
   * Delete a contact
   *
   * @param accessToken - Valid access token
   * @param contactId - Contact ID
   */
  async deleteContact(accessToken: string, contactId: string): Promise<void> {
    try {
      console.log(`[MicrosoftContactsService] Deleting contact ${contactId}...`)

      const client = createGraphClient(accessToken)

      await client.api(`/me/contacts/${contactId}`).delete()

      console.log(`[MicrosoftContactsService] Deleted contact ${contactId}`)
    } catch (error) {
      console.error('[MicrosoftContactsService] Error deleting contact:', error)
      throw new Error('Failed to delete contact')
    }
  }

  /**
   * Sync contacts to database with deduplication
   *
   * @param userId - User ID
   * @param accessToken - Valid access token
   * @param tenantId - Tenant ID
   * @returns Sync result
   */
  async syncContactsToDatabase(
    userId: string,
    accessToken: string,
    tenantId: string
  ): Promise<SyncResult> {
    const result: SyncResult = {
      success: false,
      contacts_created: 0,
      contacts_updated: 0,
      contacts_skipped: 0,
      contacts_suppressed: 0,
      errors: [],
    }

    try {
      console.log(`[MicrosoftContactsService] Starting contacts sync for user ${userId}...`)

      const db = getDatabase()

      // Fetch existing contacts for deduplication
      const existing = await db
        .selectFrom('contact')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .execute()

      const existingByEmail = new Map<string, any>()
      const existingByName = new Map<string, any>()

      for (const person of existing) {
        if (person.contacts?.email) {
          existingByEmail.set(person.contacts.email, person)
        }
        const nameKey = `${person.first_name || ''}-${person.last_name || ''}`.toLowerCase()
        if (nameKey !== '-') {
          existingByName.set(nameKey, person)
        }
      }

      // A sync neither writes into a trashed or merged-away contact nor recreates a deleted one.
      const inactive = new Set(
        (
          await sql<{ id: string }>`
            SELECT p.id FROM public.contact p
            WHERE p.tenant_id = ${tenantId}::uuid AND (p.deleted_at IS NOT NULL
              OR EXISTS (SELECT 1 FROM public.contact_merge_redirect r
                WHERE r.tenant_id = p.tenant_id AND r.source_id = p.id))
          `.execute(db)
        ).rows.map((row) => row.id)
      )

      // Fetch contacts from Microsoft
      const contacts = await this.listContacts(accessToken, 500)
      const deleted = await new ContactLifecycleService(db).deletedAddresses(
        tenantId,
        contacts.map((contact) => contact.email)
      )

      for (const contact of contacts) {
        try {
          // Check for duplicates by email
          let person = existingByEmail.get(contact.email)

          // Check for duplicates by name if no email match
          if (!person && contact.first_name && contact.last_name) {
            const nameKey = `${contact.first_name}-${contact.last_name}`.toLowerCase()
            person = existingByName.get(nameKey)
          }

          const contactData = {
            first_name: contact.first_name || '',
            last_name: contact.last_name || '',
            nickname: contact.display_name || null,
            contacts: {
              email: contact.email,
              phone: contact.phone || null,
              mobile: contact.mobile || null,
            },
            metadata: {
              source: 'microsoft',
              provider_contact_id: contact.provider_contact_id,
              imported_at: new Date().toISOString(),
            },
          }

          if (person && inactive.has(person.id)) {
            result.contacts_skipped++
            result.contacts_suppressed = (result.contacts_suppressed ?? 0) + 1
          } else if (
            !person &&
            typeof contact.email === 'string' &&
            deleted.has(contact.email.trim().toLowerCase())
          ) {
            result.contacts_skipped++
            result.contacts_suppressed = (result.contacts_suppressed ?? 0) + 1
          } else if (person) {
            // Update existing person
            await db
              .updateTable('contact')
              .set({
                ...contactData,
                updated_at: new Date(),
              })
              .where('id', '=', person.id)
              .execute()

            result.contacts_updated++
          } else {
            // Create new person
            await db
              .insertInto('contact')
              .values({
                ...contactData,
                id: crypto.randomUUID(),
                tenant_id: tenantId,
                formality: 'unknown',
                tags: {},
                created_at: new Date(),
                updated_at: new Date(),
              })
              .execute()

            result.contacts_created++
          }
        } catch (error) {
          const errorMsg = `Failed to sync contact ${contact.email}: ${error}`
          console.error(`[MicrosoftContactsService] ${errorMsg}`)
          result.errors.push(errorMsg)
        }
      }

      result.success = result.errors.length === 0
      console.log(
        `[MicrosoftContactsService] Sync complete: ${result.contacts_created} created, ${result.contacts_updated} updated, ${result.contacts_skipped} skipped, ${result.errors.length} errors`
      )

      return result
    } catch (error) {
      console.error('[MicrosoftContactsService] Error syncing contacts:', error)
      result.errors.push(`Sync failed: ${error}`)
      return result
    }
  }

  /**
   * Deduplicate imported contacts
   *
   * @param existing - Existing persons in database
   * @param imported - Imported contacts
   * @returns Deduplicated contacts
   */
  deduplicateContacts(existing: any[], imported: Contact[]): Contact[] {
    const seen = new Set<string>()
    const deduplicated: Contact[] = []

    for (const contact of imported) {
      const key =
        contact.email?.toLowerCase() || `${contact.first_name}-${contact.last_name}`.toLowerCase()

      if (!seen.has(key)) {
        seen.add(key)
        deduplicated.push(contact)
      }
    }

    return deduplicated
  }

  /**
   * Validate access by attempting to list contacts
   *
   * @param accessToken - Valid access token
   * @returns True if access is valid
   */
  async validateAccess(accessToken: string): Promise<boolean> {
    try {
      await this.listContacts(accessToken, 1)
      return true
    } catch (error) {
      console.error('[MicrosoftContactsService] Access validation failed:', error)
      return false
    }
  }

  /**
   * Map Microsoft Graph contact to internal Contact format
   */
  private mapGraphContactToContact(item: any): Contact {
    const email = item.emailAddresses?.[0]?.address || ''

    return {
      id: crypto.randomUUID(),
      provider_contact_id: item.id,
      email,
      first_name: item.givenName || '',
      last_name: item.surname || '',
      display_name: item.displayName || undefined,
      phone: item.businessPhones?.[0] || undefined,
      mobile: item.mobilePhone || undefined,
      company: item.companyName || undefined,
      job_title: item.jobTitle || undefined,
      notes: item.personalNotes || undefined,
      photo_url: undefined, // Photo requires separate API call
    }
  }

  /**
   * Map internal Contact to Microsoft Graph contact format
   */
  private mapContactToGraphContact(contact: Partial<Contact>): any {
    const graphContact: any = {
      displayName:
        contact.display_name || `${contact.first_name || ''} ${contact.last_name || ''}`.trim(),
      givenName: contact.first_name || null,
      surname: contact.last_name || null,
    }

    if (contact.email) {
      graphContact.emailAddresses = [
        {
          address: contact.email,
          name: contact.display_name || graphContact.displayName,
        },
      ]
    }

    if (contact.phone) {
      graphContact.businessPhones = [contact.phone]
    }

    if (contact.mobile) {
      graphContact.mobilePhone = contact.mobile
    }

    if (contact.company) {
      graphContact.companyName = contact.company
    }

    if (contact.job_title) {
      graphContact.jobTitle = contact.job_title
    }

    if (contact.notes) {
      graphContact.personalNotes = contact.notes
    }

    return graphContact
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

let microsoftContactsServiceInstance: MicrosoftContactsService | null = null

export function getMicrosoftContactsService(): MicrosoftContactsService {
  if (!microsoftContactsServiceInstance) {
    microsoftContactsServiceInstance = new MicrosoftContactsService()
  }
  return microsoftContactsServiceInstance
}

export function createMicrosoftContactsService(): MicrosoftContactsService {
  return new MicrosoftContactsService()
}
