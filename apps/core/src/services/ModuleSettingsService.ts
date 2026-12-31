import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'

export const MODULE_CATALOG = [
  {
    key: 'home',
    label: 'Start',
    href: '/',
    description: 'Primary workspace re-entry surface.',
  },
  {
    key: 'inbox',
    label: 'Inbox',
    href: '/inbox',
    description: 'Unified inbox for incoming work and communication.',
  },
  {
    key: 'decide',
    label: 'Decide',
    href: '/decide',
    description: 'Mail drafts, proposals and questions awaiting your decision.',
  },
  {
    key: 'work',
    label: 'Work',
    href: '/work',
    description: 'Three views for current work.',
  },
  {
    key: 'tasks',
    label: 'Views',
    href: '/tasks',
    description: 'Task board and execution workspace.',
  },
  {
    key: 'notifications',
    label: 'Notifications',
    href: '/notifications',
    description: 'Issues and review-ready work that needs attention.',
  },
  {
    key: 'initiatives',
    label: 'Initiatives',
    href: '/initiatives',
    description: 'Initiative planning and tracking.',
  },
  {
    key: 'contacts',
    label: 'Contacts',
    href: '/contacts',
    description: 'People records and relationship context.',
  },
  {
    key: 'companies',
    label: 'Companies',
    href: '/companies',
    description: 'Company accounts and organizational context.',
  },
  {
    key: 'notes',
    label: 'Notes',
    href: '/notes',
    description: 'Notes workspace and knowledge capture.',
  },
  {
    key: 'proposals',
    label: 'Proposals',
    href: '/proposals',
    description: 'Proposal generation and review.',
  },
  {
    key: 'feed',
    label: 'Feed',
    href: '/feed',
    description: 'Prepared feed and recommended actions.',
  },
  {
    key: 'briefing',
    label: 'Briefing',
    href: '/briefing',
    description: 'Saved briefing, sources and decisions.',
  },
  {
    key: 'approvals',
    label: 'Approvals',
    href: '/approvals',
    description: 'Approval queue for gated AI and workflow actions.',
  },
  {
    key: 'learnings',
    label: 'Learnings',
    href: '/learnings',
    description: 'Captured learnings and playbook refinement.',
  },
  {
    key: 'emails',
    label: 'E-Mails',
    href: '/emails',
    description: 'Email workspace and message operations.',
  },
  {
    key: 'runtime',
    label: 'Runtime',
    href: '/operations/runtime',
    description: 'Runtime bindings, validation, and activation guardrails.',
  },
  {
    key: 'behaviors',
    label: 'Behaviors',
    href: '/automations',
    description: 'Visual behavior graph builder and workflow controls.',
  },
  {
    key: 'timeline',
    label: 'Timeline',
    href: '/timeline',
    description: 'Chronological activity and operational history.',
  },
  {
    key: 'activity',
    label: 'Activity',
    href: '/operations/activity-overview',
    description: 'Measured activity overview: focus, flow, tasks, objects and events.',
  },
  {
    key: 'chat',
    label: 'Chat',
    href: '/chat',
    description: 'Chat assistant workspace.',
  },
  {
    key: 'forum',
    label: 'Forum',
    href: '/forum',
    description: 'Forum and discussion workspace.',
  },
  {
    key: 'calendar',
    label: 'Calendar',
    href: '/calendar',
    description: 'Calendar scheduling and event management.',
  },
  {
    key: 'media',
    label: 'Media',
    href: '/dam',
    description: 'Digital asset and media management.',
  },
] as const

export type ModuleKey = (typeof MODULE_CATALOG)[number]['key']
const MODULE_KEY_SET: ReadonlySet<string> = new Set(
  MODULE_CATALOG.map((catalogItem) => catalogItem.key)
)

export function isModuleKey(value: string): value is ModuleKey {
  return MODULE_KEY_SET.has(value)
}

/**
 * A plugin installation's main-navigation entry is not a catalog module, but its show/hide choice
 * lives in the same tenant `settings.modules` map under `plugin:<installationId>`, so the existing
 * sidebar customization carries it. Only `show` is meaningful: route access to a plugin is decided
 * by the installation's own state, never by this map.
 */
const PLUGIN_NAV_KEY = /^plugin:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export function isPluginNavKey(value: string): boolean {
  return PLUGIN_NAV_KEY.test(value)
}

export const MODULE_PLACEMENTS = ['top', 'more'] as const
export type ModulePlacement = (typeof MODULE_PLACEMENTS)[number]

function isModulePlacement(value: unknown): value is ModulePlacement {
  return value === 'top' || value === 'more'
}

export interface ModuleState {
  active: boolean
  show: boolean
  placement?: ModulePlacement
}

export interface ModulesSettingsResponse {
  version: 'v1'
  modules: Record<ModuleKey, ModuleState>
  order: ModuleKey[]
  catalog: Array<{
    key: ModuleKey
    label: string
    href: string
    description: string
  }>
}

type ModulePatch = Partial<ModuleState>
type ModulePatchMap = Partial<Record<ModuleKey, ModulePatch>>
type ModuleOrder = ModuleKey[]

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createDefaultModuleState(): ModuleState {
  return {
    active: true,
    show: true,
  }
}

function getDefaultModules(): Record<ModuleKey, ModuleState> {
  return Object.fromEntries(
    MODULE_CATALOG.map((catalogItem) => [catalogItem.key, createDefaultModuleState()])
  ) as Record<ModuleKey, ModuleState>
}

function normalizeModules(raw: unknown): Record<ModuleKey, ModuleState> {
  const defaults = getDefaultModules()
  const source = isObject(raw) ? raw : {}

  for (const catalogItem of MODULE_CATALOG) {
    const candidate = source[catalogItem.key]
    if (!isObject(candidate)) {
      continue
    }

    const active =
      typeof candidate.active === 'boolean' ? candidate.active : defaults[catalogItem.key].active
    const requestedShow =
      typeof candidate.show === 'boolean' ? candidate.show : defaults[catalogItem.key].show
    if (candidate.placement !== undefined && !isModulePlacement(candidate.placement)) {
      throw new OperationError(
        `Stored placement for module "${catalogItem.key}" is invalid`,
        'INVALID_MODULE_PLACEMENT',
        500
      )
    }

    defaults[catalogItem.key] = {
      active,
      show: active ? requestedShow : false,
      ...(isModulePlacement(candidate.placement) ? { placement: candidate.placement } : {}),
    }
  }

  const withPluginEntries = defaults as Record<string, ModuleState>
  for (const [key, candidate] of Object.entries(source)) {
    if (!isPluginNavKey(key) || !isObject(candidate) || typeof candidate.show !== 'boolean') {
      continue
    }
    withPluginEntries[key] = { active: true, show: candidate.show }
  }

  return defaults
}

function normalizeOrder(raw: unknown): ModuleOrder {
  const requestedOrder = Array.isArray(raw)
    ? raw.filter((value): value is ModuleKey => typeof value === 'string' && isModuleKey(value))
    : []
  const seen = new Set<string>()
  const deduped = requestedOrder.filter((key) => {
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })

  for (const catalogItem of MODULE_CATALOG) {
    if (!seen.has(catalogItem.key)) {
      deduped.push(catalogItem.key)
    }
  }

  return deduped
}

function mergeModulePatch(
  current: Record<ModuleKey, ModuleState>,
  patch: ModulePatchMap
): Record<ModuleKey, ModuleState> {
  const merged = Object.fromEntries(
    MODULE_CATALOG.map((catalogItem) => [catalogItem.key, { ...current[catalogItem.key] }])
  ) as Record<ModuleKey, ModuleState>

  for (const catalogItem of MODULE_CATALOG) {
    const candidate = patch[catalogItem.key]
    if (!candidate || !isObject(candidate)) {
      continue
    }

    merged[catalogItem.key] = {
      ...merged[catalogItem.key],
      ...(typeof candidate.active === 'boolean' ? { active: candidate.active } : {}),
      ...(typeof candidate.show === 'boolean' ? { show: candidate.show } : {}),
      ...(isModulePlacement(candidate.placement) ? { placement: candidate.placement } : {}),
    }
  }

  const mergedPluginEntries = merged as Record<string, ModuleState>
  for (const [key, state] of Object.entries(current)) {
    if (isPluginNavKey(key)) mergedPluginEntries[key] = { ...state }
  }
  for (const [key, candidate] of Object.entries(patch as Record<string, unknown>)) {
    if (!isPluginNavKey(key) || !isObject(candidate) || typeof candidate.show !== 'boolean') {
      continue
    }
    mergedPluginEntries[key] = { active: true, show: candidate.show }
  }

  return normalizeModules(merged)
}

export class ModuleSettingsService {
  private readonly db = getDatabase()

  private async getTenantSettingsObject(tenantId: string): Promise<Record<string, unknown>> {
    const query = sql<{ tenant_row: Record<string, unknown> }>`
      SELECT to_jsonb(t) AS tenant_row
      FROM tenant t
      WHERE t.id = ${tenantId}
      LIMIT 1
    `
    const result = await this.db.executeQuery(query.compile(this.db))

    const tenantRow = (result.rows[0] as { tenant_row?: Record<string, unknown> } | undefined)
      ?.tenant_row

    if (!tenantRow) {
      throw new OperationError('Tenant not found', 'NOT_FOUND', 404)
    }

    const settings = tenantRow.settings
    return isObject(settings) ? settings : {}
  }

  private toResponse(
    modules: Record<ModuleKey, ModuleState>,
    order: ModuleOrder
  ): ModulesSettingsResponse {
    return {
      version: 'v1',
      modules,
      order,
      catalog: MODULE_CATALOG.map(({ key, label, href, description }) => ({
        key,
        label,
        href,
        description,
      })),
    }
  }

  async getSettings(tenantId: string): Promise<ModulesSettingsResponse> {
    const tenantSettings = await this.getTenantSettingsObject(tenantId)
    const modules = normalizeModules(tenantSettings.modules)
    const order = normalizeOrder(tenantSettings.modules_order)

    return this.toResponse(modules, order)
  }

  async updateSettings(
    tenantId: string,
    payload: {
      modules?: ModulePatchMap
      order?: ModuleOrder
    }
  ): Promise<ModulesSettingsResponse> {
    for (const [key, candidate] of Object.entries(payload.modules ?? {})) {
      if (!isObject(candidate) || candidate.placement === undefined) continue
      if (!isModulePlacement(candidate.placement)) {
        throw new OperationError(
          `Placement for module "${key}" must be "top" or "more"`,
          'INVALID_MODULE_PLACEMENT',
          400
        )
      }
      if (isPluginNavKey(key)) {
        throw new OperationError(
          'Plugin navigation entries do not support module placement.',
          'INVALID_MODULE_PLACEMENT',
          400
        )
      }
      if (!isModuleKey(key)) {
        throw new OperationError(`Unknown module key "${key}"`, 'INVALID_MODULE_KEY', 400)
      }
    }

    const tenantSettings = await this.getTenantSettingsObject(tenantId)
    const currentModules = normalizeModules(tenantSettings.modules)
    const nextModules = payload.modules
      ? mergeModulePatch(currentModules, payload.modules)
      : currentModules
    const nextOrder = normalizeOrder(payload.order ?? tenantSettings.modules_order)
    const nextTenantSettings = {
      ...tenantSettings,
      modules: nextModules,
      modules_order: nextOrder,
    }

    await this.db
      .updateTable('tenant')
      .set({
        settings: nextTenantSettings,
        updated_at: new Date(),
      })
      .where('id', '=', tenantId)
      .execute()

    return this.toResponse(nextModules, nextOrder)
  }
}

export const moduleSettingsService = new ModuleSettingsService()
