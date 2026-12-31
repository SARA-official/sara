/**
 * Google People API (Contacts) Service
 *
 * Handles contact operations:
 * - List contacts
 * - Sync contacts to database
 * - Deduplicate contacts
 *
 * Reference: https://developers.google.com/contacts/api/rest/v1/contacts.connections
 *
 * Created: 2026-02-06
 */

import { google, type people_v1 } from 'googleapis'
import { OAuth2Client } from 'google-auth-library'
import { randomUUID } from 'crypto'
import { sql } from 'kysely'

import { getDatabase } from '../config/database'
import { ContactLifecycleService } from './contacts/lifecycle/service'

export type Contact = people_v1.Schema$Person

export interface SyncResult {
  success: boolean
  contacts_created: number
  contacts_updated: number
  contacts_skipped: number
  /** Skipped because the address belongs to a deleted (trashed or purged) contact. */
  contacts_suppressed?: number
  errors: string[]
}

export class GoogleContactsService {
  /**
   * Create a People API client with OAuth credentials
   *
   * @param accessToken - Valid access token
   */
  private createPeopleClient(accessToken: string): people_v1.People {
    const auth = new OAuth2Client()
    auth.setCredentials({ access_token: accessToken })
    return google.people({ version: 'v1', auth })
  }

  /**
   * List all contacts
   *
   * @param accessToken - Valid access token
   * @param pageSize - Number of contacts to fetch per page (max 1000)
   * @returns Array of contacts
   */
  async listContacts(
    accessToken: string,
    pageSize: number = 1000,
    maxContacts?: number
  ): Promise<Contact[]> {
    try {
      const people = this.createPeopleClient(accessToken)

      const allContacts: Contact[] = []
      let pageToken: string | undefined = ''

      do {
        const response: { data: people_v1.Schema$ListConnectionsResponse } =
          await people.people.connections.list({
            resourceName: 'people/me',
            personFields: [
              'names',
              'emailAddresses',
              'phoneNumbers',
              'organizations',
              'addresses',
              'biographies',
              'photos',
            ].join(','),
            pageSize,
            pageToken,
          })

        const connections = response.data.connections || []
        allContacts.push(...connections)

        if (maxContacts && allContacts.length >= maxContacts) {
          return allContacts.slice(0, maxContacts)
        }

        pageToken = response.data.nextPageToken ?? undefined
      } while (pageToken)

      console.log('[GoogleContactsService] Fetched ' + allContacts.length + ' contacts from Google')
      return allContacts
    } catch (error) {
      console.error('[GoogleContactsService] Error listing contacts:', error)
      throw new Error('Failed to list contacts')
    }
  }

  /**
   * Get a single contact by resource name
   *
   * @param accessToken - Valid access token
   * @param resourceName - Contact resource name
   * @returns Contact
   */
  async getContact(accessToken: string, resourceName: string): Promise<Contact> {
    try {
      const people = this.createPeopleClient(accessToken)

      const response = await people.people.get({
        resourceName,
        personFields: [
          'names',
          'emailAddresses',
          'phoneNumbers',
          'organizations',
          'addresses',
          'biographies',
          'photos',
        ].join(','),
      })

      console.log('[GoogleContactsService] Fetched contact: ' + resourceName)
      return response.data
    } catch (error) {
      console.error('[GoogleContactsService] Error getting contact:', error)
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
      const people = this.createPeopleClient(accessToken)

      const response = await people.people.createContact({
        requestBody: contact,
      })

      console.log('[GoogleContactsService] Created contact: ' + response.data.resourceName)
      return response.data
    } catch (error) {
      console.error('[GoogleContactsService] Error creating contact:', error)
      throw new Error('Failed to create contact')
    }
  }

  /**
   * Update an existing contact
   *
   * @param accessToken - Valid access token
   * @param resourceName - Contact resource name
   * @param contact - Updated contact data
   * @returns Updated contact
   */
  async updateContact(
    accessToken: string,
    resourceName: string,
    contact: Partial<Contact>
  ): Promise<Contact> {
    try {
      const people = this.createPeopleClient(accessToken)

      const response = await people.people.updateContact({
        resourceName,
        updatePersonFields: [
          'names',
          'emailAddresses',
          'phoneNumbers',
          'organizations',
          'addresses',
          'biographies',
          'photos',
        ].join(','),
        requestBody: contact,
      })

      console.log('[GoogleContactsService] Updated contact: ' + resourceName)
      return response.data
    } catch (error) {
      console.error('[GoogleContactsService] Error updating contact:', error)
      throw new Error('Failed to update contact')
    }
  }

  /**
   * Delete a contact
   *
   * @param accessToken - Valid access token
   * @param resourceName - Contact resource name
   */
  async deleteContact(accessToken: string, resourceName: string): Promise<void> {
    try {
      const people = this.createPeopleClient(accessToken)

      await people.people.deleteContact({
        resourceName,
      })

      console.log('[GoogleContactsService] Deleted contact: ' + resourceName)
    } catch (error) {
      console.error('[GoogleContactsService] Error deleting contact:', error)
      throw new Error('Failed to delete contact')
    }
  }

  /**
   * Sync contacts from Google to database
   *
   * @param userId - User ID for database operations
   * @param accessToken - Valid access token
   * @param tenantId - Tenant ID (optional, will be fetched from user)
   * @returns Sync result
   */
  async syncContactsToDatabase(
    userId: string,
    accessToken: string,
    tenantId?: string,
    options: {
      limit?: number
    } = {}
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
      // Get database instance
      const db = getDatabase()

      // Resolve tenant_id from the authenticated user when callers do not provide it.
      let resolvedTenantId = tenantId
      if (!resolvedTenantId) {
        const userResult = await sql<{ tenant_id: string }>`
          SELECT tenant_id
          FROM "user"
          WHERE id = ${userId}
          LIMIT 1
        `.execute(db)

        if (!userResult.rows[0]) {
          throw new Error('User not found')
        }
        resolvedTenantId = userResult.rows[0].tenant_id
      }

      // Fetch contacts from Google with optional upper limit.
      const requestedLimit =
        options.limit && options.limit > 0 ? Math.floor(options.limit) : undefined
      const contacts = await this.listContacts(accessToken, 1000, requestedLimit)

      // Get existing contacts from database
      const existingContacts = await db
        .selectFrom('contact')
        .select(['id', 'first_name', 'last_name', 'contacts', 'metadata'])
        .where('tenant_id', '=', resolvedTenantId)
        .execute()

      // Transform Google contacts to Person format
      const importedContacts = contacts
        .filter((c) => c.names && c.names.length > 0) // Only include contacts with names
        .map((contact) => this.googleContactToContact(contact))

      // Deduplicate contacts. Existing rows include trashed and merged-away contacts, so a
      // contact in the trash is never created a second time while it can still be restored.
      const newContacts = this.deduplicateContacts(existingContacts, importedContacts)
      // A deleted contact's address is not recreated by a sync, also after purge.
      const deleted = await new ContactLifecycleService(db).deletedAddresses(
        resolvedTenantId,
        newContacts.map((contact) => contact.email)
      )

      // Insert new contacts
      for (const contact of newContacts) {
        if (typeof contact.email === 'string' && deleted.has(contact.email.trim().toLowerCase())) {
          result.contacts_suppressed = (result.contacts_suppressed ?? 0) + 1
          continue
        }
        try {
          const contactRole = contact.title || null
          await db
            .insertInto('contact')
            .values({
              id: randomUUID(),
              tenant_id: resolvedTenantId,
              first_name: contact.first_name,
              last_name: contact.last_name,
              formality: 'unknown',
              contacts: {
                email: contact.email,
                phone: contact.phone,
                ...(contactRole ? { role: contactRole } : {}),
              },
              notes: contact.notes,
              metadata: {
                source: 'google_contacts',
                google_resource_name: contact.google_resource_name,
                ...(contact.company ? { company: contact.company } : {}),
              },
              created_at: new Date(),
              updated_at: new Date(),
            })
            .execute()

          result.contacts_created++
        } catch (error) {
          result.errors.push(
            'Failed to create contact for ' +
              contact.first_name +
              ' ' +
              contact.last_name +
              ': ' +
              error
          )
        }
      }

      result.contacts_skipped =
        importedContacts.length - newContacts.length + (result.contacts_suppressed ?? 0)
      result.success = result.errors.length === 0

      console.log(
        '[GoogleContactsService] Sync complete: ' +
          result.contacts_created +
          ' created, ' +
          result.contacts_skipped +
          ' skipped (' +
          (result.contacts_suppressed ?? 0) +
          ' of them deleted contacts)'
      )
    } catch (error) {
      result.errors.push('Sync failed: ' + error)
      console.error('[GoogleContactsService] Sync failed:', error)
    }

    return result
  }

  /**
   * Transform Google contact to CRM Person format
   *
   * @param contact - Google contact object
   * @returns CRM Person object
   */
  googleContactToContact(contact: Contact): any {
    const primaryName = contact.names?.[0]
    const primaryEmail = contact.emailAddresses?.[0]
    const primaryPhone = contact.phoneNumbers?.[0]
    const primaryOrganization = contact.organizations?.[0]
    return {
      first_name: primaryName?.givenName || '',
      last_name: primaryName?.familyName || '',
      email: primaryEmail?.value || null,
      phone: primaryPhone?.value || null,
      company: primaryOrganization?.name || null,
      title: primaryOrganization?.title || null,
      notes: contact.biographies?.[0]?.value || null,
      photo_url: contact.photos?.[0]?.url || null,
      // Store Google resource name for sync
      google_resource_name: contact.resourceName,
    }
  }

  /**
   * Deduplicate contacts by email and name
   *
   * @param existing - Existing persons in database
   * @param imported - Imported contacts from Google
   * @returns Deduplicated contact list
   */
  deduplicateContacts(existing: any[], imported: any[]): any[] {
    const existingEmails = new Set(
      existing
        .map((p) => p?.contacts?.email || p?.email)
        .filter(Boolean)
        .map((email: string) => email.toLowerCase())
    )
    const existingNames = new Set(
      existing
        .filter((p) => p.first_name && p.last_name)
        .map((p) => p.first_name.toLowerCase() + '|' + p.last_name.toLowerCase())
    )

    return imported.filter((contact) => {
      // Skip if no identifying info
      if (!contact.email && (!contact.first_name || !contact.last_name)) {
        return false
      }

      // Skip if email exists
      if (contact.email && existingEmails.has(contact.email.toLowerCase())) {
        return false
      }

      // Skip if name exists
      if (contact.first_name && contact.last_name) {
        const nameKey = contact.first_name.toLowerCase() + '|' + contact.last_name.toLowerCase()
        if (existingNames.has(nameKey)) {
          return false
        }
      }

      return true
    })
  }

  /**
   * Validate access token
   *
   * @param accessToken - Access token to validate
   * @returns True if token is valid
   */
  async validateAccess(accessToken: string): Promise<boolean> {
    try {
      const people = this.createPeopleClient(accessToken)
      await people.people.connections.list({
        resourceName: 'people/me',
        personFields: 'names,emailAddresses',
        pageSize: 1,
      })
      return true
    } catch {
      return false
    }
  }
}

export const googleContactsService = new GoogleContactsService()
