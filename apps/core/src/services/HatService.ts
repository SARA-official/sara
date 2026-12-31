/**
 * Hat Service
 *
 * Business logic for Hat/Context CRUD operations
 * Hats represent different professional roles/identities (e.g., "CEO @ TechCorp", "Consultant")
 */

import { OperationError, ValidationError, NotFoundError } from '../utils/errors'
import { getDatabase } from '../config/database'
import type { Database, NewHat, HatUpdate } from '../config/database'
import { getOrCreateUnassignedHatId } from './hat-context'
import { sql, type Kysely, type Selectable } from 'kysely'
import { getKnowledgeJobService } from './KnowledgeJobService'

type Hat = Selectable<Database['hats']>
type Contact = Selectable<Database['contact']>
type Company = Selectable<Database['company']>

export class HatService {
  private async listBlockingHatReferenceTables(
    db: Kysely<Database>
  ): Promise<Array<{ table_name: string; has_tenant_id: boolean }>> {
    const result = await sql<{ table_name: string; has_tenant_id: boolean }>`
      WITH hat_constraints AS (
        SELECT DISTINCT
          cls.relname AS table_name
        FROM pg_constraint con
        JOIN pg_class cls ON cls.oid = con.conrelid
        JOIN pg_namespace ns ON ns.oid = cls.relnamespace
        JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS key(attnum, ord) ON true
        JOIN pg_attribute att ON att.attrelid = cls.oid AND att.attnum = key.attnum
        WHERE con.contype = 'f'
          AND con.confrelid = 'public.hats'::regclass
          AND ns.nspname = 'public'
          AND att.attname = 'hat_id'
          AND con.confdeltype IN ('r', 'a')
      )
      SELECT
        hc.table_name,
        EXISTS (
          SELECT 1
          FROM information_schema.columns tc
          WHERE tc.table_schema = 'public'
            AND tc.table_name = hc.table_name
            AND tc.column_name = 'tenant_id'
        ) AS has_tenant_id
      FROM hat_constraints hc
      ORDER BY hc.table_name
    `.execute(db)

    return result.rows.filter((row) => row.table_name !== 'task')
  }

  private async reassignHatReferences(
    db: Kysely<Database>,
    tenantId: string,
    fromHatId: string,
    toHatId: string
  ): Promise<void> {
    if (fromHatId === toHatId) {
      return
    }

    const targetTables = await this.listBlockingHatReferenceTables(db)

    for (const target of targetTables) {
      if (target.has_tenant_id) {
        await sql`
          UPDATE ${sql.id(target.table_name)}
          SET hat_id = ${toHatId}
          WHERE hat_id = ${fromHatId}
            AND tenant_id = ${tenantId}
        `.execute(db)
      } else {
        await sql`
          UPDATE ${sql.id(target.table_name)}
          SET hat_id = ${toHatId}
          WHERE hat_id = ${fromHatId}
        `.execute(db)
      }
    }
  }

  private async prepareTasksForHatDelete(
    db: Kysely<Database>,
    tenantId: string,
    fromHatId: string,
    toHatId: string
  ): Promise<void> {
    // Initiative rows are deleted on hat delete (ON DELETE CASCADE).
    // Detach task.initiative_id first so task triggers don't raise during FK nulling.
    await sql`
      UPDATE task t
      SET initiative_id = NULL,
          hat_id = ${toHatId},
          updated_at = NOW()
      WHERE t.tenant_id = ${tenantId}
        AND t.hat_id = ${fromHatId}
        AND t.initiative_id IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM initiative i
          WHERE i.id = t.initiative_id
            AND i.tenant_id = t.tenant_id
            AND i.hat_id = ${fromHatId}
        )
    `.execute(db)

    // Remaining task rows without initiative linkage can be moved directly.
    await sql`
      UPDATE task t
      SET hat_id = ${toHatId},
          updated_at = NOW()
      WHERE t.tenant_id = ${tenantId}
        AND t.hat_id = ${fromHatId}
        AND t.initiative_id IS NULL
    `.execute(db)
  }

  private normalizeQuotedInput(value: string): string {
    const trimmed = value.trim()
    return trimmed.replace(/^['"]+|['"]+$/g, '').trim()
  }

  private normalizeLinks(
    links: Array<{ label: string; url: string }>
  ): Array<{ label: string; url: string }> {
    return links
      .map((link) => ({
        label: this.normalizeQuotedInput(link.label),
        url: this.normalizeQuotedInput(link.url),
      }))
      .filter((link) => link.label.length > 0 || link.url.length > 0)
  }

  /**
   * List all hats for a tenant
   */
  async list(tenantId: string): Promise<Hat[]> {
    const db = getDatabase()

    return await db
      .selectFrom('hats')
      .where('tenant_id', '=', tenantId)
      .orderBy('sort_order', 'asc')
      .orderBy('name', 'asc')
      .selectAll()
      .execute()
  }

  /**
   * Get hat by ID
   */
  async getById(id: string): Promise<Hat | null> {
    const db = getDatabase()
    const hat = await db.selectFrom('hats').where('id', '=', id).selectAll().executeTakeFirst()

    return hat || null
  }

  async getByIdForTenant(id: string, tenantId: string): Promise<Hat | null> {
    const db = getDatabase()
    const hat = await db
      .selectFrom('hats')
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .selectAll()
      .executeTakeFirst()

    return hat || null
  }

  /**
   * Get default hat for tenant
   */
  async getDefault(tenantId: string): Promise<Hat | null> {
    const db = getDatabase()
    const hat = await db
      .selectFrom('hats')
      .where('tenant_id', '=', tenantId)
      .where('is_default', '=', true)
      .selectAll()
      .executeTakeFirst()

    return hat || null
  }

  /**
   * Create a new hat
   */
  async create(data: NewHat): Promise<Hat> {
    const db = getDatabase()
    const normalizedLinks = this.normalizeLinks(data.links ?? [])

    // Check if hat with same name already exists for this tenant
    const existing = await db
      .selectFrom('hats')
      .where('tenant_id', '=', data.tenant_id)
      .where('name', '=', data.name)
      .selectAll()
      .executeTakeFirst()

    if (existing) {
      throw new ValidationError('Hat with this name already exists for this tenant')
    }

    const hat = await db
      .insertInto('hats')
      .values({
        tenant_id: data.tenant_id,
        name: data.name,
        description: data.description ?? null,
        links: sql`${JSON.stringify(normalizedLinks)}::jsonb` as any,
        icon: data.icon ?? 'Briefcase',
        color: data.color ?? 'blue',
        sort_order: data.sort_order ?? 0,
        prompt_fragment: data.prompt_fragment ?? null,
        is_default: data.is_default ?? false,
        is_system: false,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: hat.tenant_id,
        entityType: 'hat',
        entityId: hat.id,
        source: 'hat_service.create',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue hat create refresh', error)
      )
    return hat
  }

  /**
   * Update a hat
   */
  async update(id: string, data: HatUpdate): Promise<Hat> {
    const db = getDatabase()
    const hat = await this.getById(id)

    if (!hat) {
      throw new NotFoundError('Hat not found')
    }

    if (hat.is_system) {
      if (data.name && data.name !== hat.name) {
        throw new ValidationError('System hats cannot be renamed')
      }
      if (hat.name === 'Unassigned' && data.is_default === false) {
        throw new ValidationError('Unassigned system hat must remain default')
      }
    }

    const normalizedLinks = Array.isArray(data.links) ? this.normalizeLinks(data.links) : undefined
    const restData = { ...data }
    delete restData.links

    const updated = await db
      .updateTable('hats')
      .set({
        ...restData,
        ...(normalizedLinks !== undefined
          ? { links: sql`${JSON.stringify(normalizedLinks)}::jsonb` as any }
          : {}),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()

    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: updated.tenant_id,
        entityType: 'hat',
        entityId: updated.id,
        source: 'hat_service.update',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue hat update refresh', error)
      )
    return updated
  }

  /**
   * Delete a hat
   */
  async delete(id: string): Promise<void> {
    const hat = await this.getById(id)

    if (!hat) {
      throw new NotFoundError('Hat not found')
    }

    await this.deleteForTenant(id, hat.tenant_id)
  }

  async deleteForTenant(id: string, tenantId: string): Promise<void> {
    const db = getDatabase()
    const hat = await this.getByIdForTenant(id, tenantId)

    if (!hat) {
      throw new NotFoundError('Hat not found')
    }

    if (hat.is_system) {
      throw new ValidationError('System hats cannot be deleted')
    }
    // They would go with it, and the database refuses that for orders and milestones.
    const { rows: kept } = await sql<{ name: string }>`SELECT i.name FROM initiative i
      WHERE i.tenant_id = ${tenantId}::uuid AND i.hat_id = ${id}::uuid AND (i.order_rules OR EXISTS (
        SELECT 1 FROM initiative_deliverable d WHERE d.tenant_id = i.tenant_id AND d.initiative_id = i.id)) ORDER BY i.name`.execute(db)
    if (kept.length) {
      throw new OperationError(
        `This area still holds projects with orders or milestones: ${kept.map(({ name }) => name).join(', ')}. Move them to another area first.`,
        'HAT_HAS_PROJECTS', 409
      )
    }

    await db.transaction().execute(async (trx) => {
      const fallbackHatId = await getOrCreateUnassignedHatId(trx, tenantId)

      await this.prepareTasksForHatDelete(trx, tenantId, id, fallbackHatId)
      await this.reassignHatReferences(trx, tenantId, id, fallbackHatId)

      if (hat.is_default) {
        await trx
          .updateTable('hats')
          .set({ is_default: false, updated_at: new Date() })
          .where('tenant_id', '=', tenantId)
          .execute()

        await trx
          .updateTable('hats')
          .set({ is_default: true, updated_at: new Date() })
          .where('id', '=', fallbackHatId)
          .where('tenant_id', '=', tenantId)
          .execute()
      }

      await trx.deleteFrom('user_settings')
        .where('tenant_id', '=', tenantId)
        .where('key', 'in', [`hat.${hat.id}.mail.preferences.v1`, `hat.${hat.id}.onboarding.sent_mail_state.v1`])
        .execute()
      await trx.deleteFrom('hats').where('id', '=', id).where('tenant_id', '=', tenantId).execute()
    })
    await getKnowledgeJobService().invalidatePrimaryEntity(tenantId, 'hat', id)
  }

  /**
   * Set hat as default for tenant
   * Unsets default flag for all other hats
   */
  async setDefault(hatId: string, tenantId: string): Promise<void> {
    const db = getDatabase()

    // Verify hat exists and belongs to tenant
    const hat = await this.getById(hatId)
    if (!hat) {
      throw new NotFoundError('Hat not found')
    }
    if (hat.tenant_id !== tenantId) {
      throw new ValidationError('Hat does not belong to this tenant')
    }

    // Unset default for all hats in tenant
    await db
      .updateTable('hats')
      .set({ is_default: false })
      .where('tenant_id', '=', tenantId)
      .execute()

    // Set default for this hat
    await db.updateTable('hats').set({ is_default: true }).where('id', '=', hatId).execute()
  }

  /**
   * Ensure tenant has an Unassigned system hat and return it.
   */
  async getOrCreateUnassigned(tenantId: string): Promise<Hat> {
    const db = getDatabase()
    const id = await getOrCreateUnassignedHatId(db, tenantId)
    const hat = await this.getById(id)
    if (!hat) {
      throw new NotFoundError('Failed to resolve Unassigned hat')
    }
    return hat
  }

  // ============================================================
  // Contact Associations
  // ============================================================

  /**
   * Add a person to a hat
   */
  async addContactToHat(contactId: string, hatId: string, roleInContext?: string): Promise<void> {
    const db = getDatabase()

    // Verify both person and hat exist
    const person = await db
      .selectFrom('contact')
      .where('id', '=', contactId)
      .selectAll()
      .executeTakeFirst()

    if (!person) {
      throw new NotFoundError('Contact not found')
    }

    const hat = await this.getById(hatId)
    if (!hat) {
      throw new NotFoundError('Hat not found')
    }

    await db
      .insertInto('contact_hats')
      .values({
        contact_id: contactId,
        hat_id: hatId,
        role_in_context: roleInContext ?? null,
        tenant_id: person.tenant_id,
        created_at: new Date(),
      })
      .onConflict((oc) => oc.doNothing())
      .execute()
  }

  /**
   * Remove a person from a hat
   */
  async removeContactFromHat(contactId: string, hatId: string): Promise<void> {
    const db = getDatabase()

    await db
      .deleteFrom('contact_hats')
      .where('contact_id', '=', contactId)
      .where('hat_id', '=', hatId)
      .execute()
  }

  /**
   * Get all people for a hat
   */
  async getPeopleForHat(hatId: string): Promise<Contact[]> {
    const db = getDatabase()

    return await db
      .selectFrom('contact_hats')
      .innerJoin('contact', 'contact.id', 'contact_hats.contact_id')
      .where('contact_hats.hat_id', '=', hatId)
      .selectAll('contact')
      .execute()
  }

  // ============================================================
  // Company Associations
  // ============================================================

  /**
   * Add a company to a hat
   */
  async addCompanyToHat(companyId: string, hatId: string): Promise<void> {
    const db = getDatabase()

    // Verify both company and hat exist
    const company = await db
      .selectFrom('company')
      .where('id', '=', companyId)
      .selectAll()
      .executeTakeFirst()

    if (!company) {
      throw new NotFoundError('Company not found')
    }

    const hat = await this.getById(hatId)
    if (!hat) {
      throw new NotFoundError('Hat not found')
    }

    await db
      .insertInto('company_hats')
      .values({
        company_id: companyId,
        hat_id: hatId,
        created_at: new Date(),
      })
      .onConflict((oc) => oc.doNothing())
      .execute()
  }

  /**
   * Remove a company from a hat
   */
  async removeCompanyFromHat(companyId: string, hatId: string): Promise<void> {
    const db = getDatabase()

    await db
      .deleteFrom('company_hats')
      .where('company_id', '=', companyId)
      .where('hat_id', '=', hatId)
      .execute()
  }

  /**
   * Get all companies for a hat
   */
  async getCompaniesForHat(hatId: string): Promise<Company[]> {
    const db = getDatabase()

    return await db
      .selectFrom('company_hats')
      .innerJoin('company', 'company.id', 'company_hats.company_id')
      .where('company_hats.hat_id', '=', hatId)
      .select([
        'company.id',
        'company.tenant_id',
        'company.name',
        'company.industry',
        'company.website',
        'company.size',
        'company.contacts',
        'company.metadata',
        'company.created_at',
        'company.updated_at',
      ])
      .execute()
  }

  // ============================================================
  // Query Helpers
  // ============================================================

  /**
   * Get hats for a person
   */
  async getHatsForContact(contactId: string): Promise<Hat[]> {
    const db = getDatabase()

    return (await db
      .selectFrom('contact_hats')
      .innerJoin('hats', 'hats.id', 'contact_hats.hat_id')
      .where('contact_hats.contact_id', '=', contactId)
      .select([
        'hats.id',
        'hats.tenant_id',
        'hats.name',
        'hats.description',
        'hats.links',
        'hats.icon',
        'hats.color',
        'hats.sort_order',
        'hats.prompt_fragment',
        'hats.is_default',
        'hats.is_system',
        'hats.created_at',
        'hats.updated_at',
        'contact_hats.role_in_context',
      ])
      .orderBy('hats.sort_order', 'asc')
      .orderBy('hats.name', 'asc')
      .execute()) as any
  }

  /**
   * Get hats for a company
   */
  async getHatsForCompany(companyId: string): Promise<Hat[]> {
    const db = getDatabase()

    return await db
      .selectFrom('company_hats')
      .innerJoin('hats', 'hats.id', 'company_hats.hat_id')
      .where('company_hats.company_id', '=', companyId)
      .selectAll()
      .orderBy('hats.sort_order', 'asc')
      .orderBy('hats.name', 'asc')
      .execute()
  }
}

// Export singleton instance
export const hatService = new HatService()
