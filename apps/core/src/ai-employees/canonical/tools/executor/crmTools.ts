import {
  sql,
  formatStructuredError,
  extractContactEmails,
  ContactSelector,
  loadContactBySelector,
  type CanonicalAgentExecutorContext,
} from './shared'

export async function executeCanonicalAgentCrmTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, db, parsed } = ctx

  switch (input.toolName) {
    case 'crm_contact_lookup_one':
    case 'crm_contact_read': {
      const selector =
        input.toolName === 'crm_contact_read'
          ? ({
              selector_type: 'contact_id',
              contact_id: (parsed.data as { contact_id: string }).contact_id,
            } as const)
          : (parsed.data as ContactSelector)

      const result = await loadContactBySelector(db, input.tenantId, selector)
      if (!result.ok) {
        if (selector.selector_type === 'name' && result.error.error_code === 'NOT_FOUND') {
          return JSON.stringify(
            {
              status: 'not_found',
              selector,
              message:
                'No exact CRM contact matched this name. Continue evidence research with the literal name/email clues, or ask the user for an email/contact if an exact CRM record is required.',
              recovery: result.error.recovery ?? null,
            },
            null,
            2
          )
        }
        return formatStructuredError(result.error)
      }

      return JSON.stringify(result.value, null, 2)
    }

    case 'crm_contact_lookup_many': {
      const payload = parsed.data as {
        selectors: ContactSelector[]
      }

      const settled = await Promise.allSettled(
        payload.selectors.map(async (selector, index) => {
          const result = await loadContactBySelector(db, input.tenantId, selector)
          if (!result.ok) {
            if (selector.selector_type === 'name' && result.error.error_code === 'NOT_FOUND') {
              return {
                index,
                selector,
                status: 'not_found' as const,
                message:
                  'No exact CRM contact matched this name. Continue with literal name/email evidence unless an exact CRM record is required.',
                recovery: result.error.recovery ?? null,
              }
            }
            return {
              index,
              selector,
              status: 'error' as const,
              error: result.error,
            }
          }

          return {
            index,
            selector,
            status: 'success' as const,
            contact: result.value,
          }
        })
      )

      const batchResults = settled.map((settledResult, index) => {
        if (settledResult.status === 'rejected') {
          return {
            index,
            status: 'error' as const,
            selector: payload.selectors[index],
            error: {
              error_code: 'EXECUTION_ERROR' as const,
              message:
                settledResult.reason instanceof Error
                  ? settledResult.reason.message
                  : String(settledResult.reason),
              runtime_retryable: false,
              planner_retryable: true,
            },
          }
        }
        return settledResult.value
      })

      return JSON.stringify(batchResults, null, 2)
    }

    case 'crm_contact_search_text':
    case 'crm_contact_search': {
      const payload =
        input.toolName === 'crm_contact_search'
          ? { text: (parsed.data as { query: string }).query.trim(), limit: 5 }
          : (parsed.data as { text: string; limit: number })
      const likeTerm = `%${payload.text.trim()}%`

      const rows = await db
        .selectFrom('contact as p')
        .leftJoin('contact_company as cc', (join) =>
          join.onRef('cc.contact_id', '=', 'p.id').onRef('cc.tenant_id', '=', 'p.tenant_id')
        )
        .leftJoin('company as c', (join) =>
          join.onRef('c.id', '=', 'cc.company_id').onRef('c.tenant_id', '=', 'p.tenant_id')
        )
        .select([
          'p.id',
          'p.first_name',
          'p.last_name',
          'p.nickname',
          'p.contacts',
          'c.name as company_name',
        ])
        .where('p.tenant_id', '=', input.tenantId)
        .where((eb) =>
          eb.or([
            eb('p.first_name', 'ilike', likeTerm),
            eb('p.last_name', 'ilike', likeTerm),
            eb('p.nickname', 'ilike', likeTerm),
            sql<boolean>`concat_ws(' ', p.first_name, p.last_name) ILIKE ${likeTerm}`,
            sql<boolean>`coalesce(p.contacts->>'email', '') ILIKE ${likeTerm}`,
            sql<boolean>`CAST(coalesce(p.contacts, '{}'::jsonb) AS TEXT) ILIKE ${likeTerm}`,
            sql<boolean>`coalesce(c.name, '') ILIKE ${likeTerm}`,
          ])
        )
        .orderBy('p.last_name', 'asc')
        .orderBy('p.first_name', 'asc')
        .limit(Math.max(1, Math.min(payload.limit ?? 5, 20)))
        .execute()
      const dedupedRows = Array.from(new Map(rows.map((row) => [row.id, row])).values())

      return JSON.stringify(
        dedupedRows.map((row) => ({
          id: row.id,
          first_name: row.first_name,
          last_name: row.last_name,
          nickname: row.nickname,
          emails: extractContactEmails(
            (row.contacts as Record<string, unknown> | null | undefined) ?? {}
          ),
          company_name: row.company_name ?? null,
        })),
        null,
        2
      )
    }

    default:
      return null
  }
}
