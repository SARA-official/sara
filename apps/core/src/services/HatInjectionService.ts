import crypto from 'crypto'
import { getDatabase } from '../config/database'
import { NotFoundError } from '../utils/errors'

type InjectionEntityLink = {
  entity_type: string
  entity_id: string
  label?: string | null
  tag?: string | null
}

export interface HatInjectionBlock {
  hat: {
    id: string | null
    key: string
    name: string
    description: string | null
  }
  prompt_fragment: string | null
  meta: {
    summary: string | null
    goals: string[] | null
    constraints: string[] | null
    priorities: string[] | null
  }
  links: {
    url_links: Array<{ label: string; url: string }>
    entity_links: InjectionEntityLink[]
  }
  context_pack: {
    compact_summary: string
    referenced_entity_counts: Record<string, number>
    pointers: Array<{ type: string; id: string }>
  }
  unassigned_overview?: {
    hats: Array<{ id: string; key: string; name: string; short_summary: string | null }>
    active_hat_hint: string
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  )
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

function normalizeUrlLinks(input: unknown): Array<{ label: string; url: string }> {
  if (!Array.isArray(input)) return []
  return input
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const row = item as Record<string, unknown>
      const label = typeof row.label === 'string' ? row.label.trim() : ''
      const url = typeof row.url === 'string' ? row.url.trim() : ''
      if (!label || !url) return null
      return { label, url }
    })
    .filter((item): item is { label: string; url: string } => Boolean(item))
}

function asStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const list = value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0)
  return list.length > 0 ? list : null
}

export class HatInjectionService {
  constructor(private db = getDatabase()) {}

  private hash(block: HatInjectionBlock): string {
    return crypto.createHash('sha256').update(stableStringify(block)).digest('hex')
  }

  private async cache(
    tenantId: string,
    hatId: string | null,
    hash: string,
    block: HatInjectionBlock
  ) {
    try {
      await this.db
        .insertInto('hat_injection_cache')
        .values({
          tenant_id: tenantId,
          hat_id: hatId,
          injection_hash: hash,
          injection_json: block as any,
          created_at: new Date(),
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'hat_id', 'injection_hash']).doNothing())
        .execute()
    } catch {
      // best-effort cache only
    }
  }

  private async latestMetaByHat(tenantId: string, hatId: string) {
    const rows = await this.db
      .selectFrom('hat_meta')
      .select(['key', 'value_json', 'created_at'])
      .where('tenant_id', '=', tenantId)
      .where('hat_id', '=', hatId)
      .where('key', 'not in', ['mail.preferences.v1', 'onboarding.sent_mail_state.v1'])
      .orderBy('created_at', 'desc')
      .limit(200)
      .execute()
      .catch(() => [] as Array<{ key: string; value_json: unknown }>)

    const map = new Map<string, unknown>()
    for (const row of rows) {
      if (!map.has(row.key)) map.set(row.key, row.value_json)
    }
    return map
  }

  async getInjectionBlock(tenantId: string, hatId: string) {
    const hat = await this.db
      .selectFrom('hats')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', hatId)
      .executeTakeFirst()

    if (!hat) throw new NotFoundError('Hat not found')

    const entityLinks = await this.db
      .selectFrom('hat_links')
      .select(['entity_type', 'entity_id', 'tag'])
      .where('tenant_id', '=', tenantId)
      .where('hat_id', '=', hatId)
      .orderBy('created_at', 'asc')
      .limit(50)
      .execute()
      .catch(() => [] as Array<{ entity_type: string; entity_id: string; tag: string | null }>)

    const metaByKey = await this.latestMetaByHat(tenantId, hatId)
    const goals = asStringList(metaByKey.get('goals'))
    const constraints = asStringList(metaByKey.get('constraints'))
    const priorities = asStringList(
      metaByKey.get('current_priorities') ?? metaByKey.get('priorities')
    )

    const counts = entityLinks.reduce<Record<string, number>>((acc, row) => {
      acc[row.entity_type] = (acc[row.entity_type] || 0) + 1
      return acc
    }, {})

    const block: HatInjectionBlock = {
      hat: {
        id: hat.id,
        key: hat.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_|_$/g, ''),
        name: hat.name,
        description: hat.description,
      },
      prompt_fragment: hat.prompt_fragment,
      meta: {
        summary:
          typeof metaByKey.get('summary') === 'string'
            ? (metaByKey.get('summary') as string)
            : null,
        goals,
        constraints,
        priorities,
      },
      links: {
        url_links: normalizeUrlLinks(hat.links).slice(0, 50),
        entity_links: entityLinks.map((row) => ({
          entity_type: row.entity_type,
          entity_id: row.entity_id,
          tag: row.tag,
        })),
      },
      context_pack: {
        compact_summary:
          typeof metaByKey.get('summary') === 'string' &&
          (metaByKey.get('summary') as string).trim()
            ? `${hat.name}: ${(metaByKey.get('summary') as string).trim()}`
            : `${hat.name}: ${(hat.description || 'No summary set').trim()}`,
        referenced_entity_counts: counts,
        pointers: entityLinks
          .slice(0, 100)
          .map((row) => ({ type: row.entity_type, id: row.entity_id })),
      },
    }

    const injectionHash = this.hash(block)
    await this.cache(tenantId, hatId, injectionHash, block)
    return { injection_block: block, injection_hash: injectionHash }
  }

  async getUnassignedInjectionBlock(tenantId: string) {
    const hats = await this.db
      .selectFrom('hats')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at', 'asc')
      .orderBy('name', 'asc')
      .limit(50)
      .execute()

    const hatsWithSummary = await Promise.all(
      hats.map(async (hat) => {
        const meta = await this.latestMetaByHat(tenantId, hat.id)
        const summaryMeta = meta.get('summary')
        const shortSummary =
          typeof summaryMeta === 'string' && summaryMeta.trim().length > 0
            ? summaryMeta.trim()
            : hat.description
        return {
          id: hat.id,
          key: hat.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_|_$/g, ''),
          name: hat.name,
          short_summary: shortSummary || null,
        }
      })
    )

    const block: HatInjectionBlock = {
      hat: {
        id: null,
        key: 'unassigned',
        name: 'Unassigned',
        description: 'No explicit hat selected.',
      },
      prompt_fragment: null,
      meta: {
        summary:
          'No hat selected. Work across contexts is restricted to discovery and clarification.',
        goals: null,
        constraints: [
          'Do not assume hat context.',
          'Ask CEO to select a hat when scope is unclear.',
        ],
        priorities: null,
      },
      links: {
        url_links: [],
        entity_links: [],
      },
      context_pack: {
        compact_summary: `Unassigned mode with ${hatsWithSummary.length} available hats.`,
        referenced_entity_counts: { hats: hatsWithSummary.length },
        pointers: hatsWithSummary.map((hat) => ({ type: 'hat', id: hat.id })),
      },
      unassigned_overview: {
        hats: hatsWithSummary,
        active_hat_hint: 'Select a hat to scope work; if unclear, ask CEO to choose hat.',
      },
    }

    const injectionHash = this.hash(block)
    await this.cache(tenantId, null, injectionHash, block)
    return { injection_block: block, injection_hash: injectionHash }
  }
}

export const hatInjectionService = new HatInjectionService()
