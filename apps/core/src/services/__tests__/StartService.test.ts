import { describe, expect, it } from 'vitest'
import {
  buildSystemPresetItems,
  normalizeLayoutDefinition,
  normalizeTenantStartState,
  normalizeUserStartState,
  pickResolvedLayout,
  resolveResumeLabel,
  resolveResumeRoute,
} from '../StartService'

describe('StartService helpers', () => {
  it('normalizes layout definitions with canonical canvas blocks', () => {
    const layout = normalizeLayoutDefinition({
      name: 'Custom',
      description: 'Test layout',
      scope: 'personal',
      blocks: {
        attention_queue: { enabled: true, order: 4, width: 'wide', collapsed: false },
      },
    })

    expect(layout).not.toBeNull()
    expect(layout?.blocks).toHaveLength(7)
    expect(layout?.blocks.map((block) => block.key)).toEqual([
      'attention_queue',
      'now',
      'workforce_updates',
      'recent_emails',
      'upcoming_calendar',
      'recent_learnings',
      'recent_context',
    ])
    expect(layout?.name).toBe('Custom')
    expect(layout?.description).toBe('Test layout')
  })

  it('normalizes tenant and user state with safe defaults', () => {
    const tenantState = normalizeTenantStartState({
      version: 'v1',
      default_layout_id: 'missing',
      tenant_templates: {
        demo: {
          name: 'Demo',
          description: null,
          scope: 'tenant',
          preset_key: null,
          blocks: [],
        },
      },
    })

    const userState = normalizeUserStartState({
      version: 'v1',
      active_layout_id: 'demo',
      personal_layouts: {
        demo: {
          name: 'Personal Demo',
          description: null,
          scope: 'personal',
          preset_key: null,
          blocks: [],
        },
      },
    })

    expect(tenantState.default_layout_id).toBe('missing')
    expect(Object.keys(tenantState.tenant_templates)).toEqual(['demo'])
    expect(userState.active_layout_id).toBe('demo')
    expect(Object.keys(userState.personal_layouts)).toEqual(['demo'])
  })

  it('prefers the active user layout over tenant defaults and presets', () => {
    const systemPresets = buildSystemPresetItems(null, 'preset:founder-v1')
    const tenantTemplate = {
      version: 'v1' as const,
      id: 'tenant-template:one',
      name: 'Tenant Template',
      description: null,
      scope: 'tenant' as const,
      preset_key: null,
      blocks: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      is_builtin: false,
      is_active: false,
      is_default: false,
    }
    const personalLayout = {
      version: 'v1' as const,
      id: 'personal:one',
      name: 'Personal',
      description: null,
      scope: 'personal' as const,
      preset_key: null,
      blocks: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      is_builtin: false,
      is_active: true,
      is_default: false,
    }

    const resolved = pickResolvedLayout(
      systemPresets,
      [tenantTemplate],
      [personalLayout],
      'personal:one',
      'preset:founder-v1'
    )

    expect(resolved.id).toBe('personal:one')
    expect(resolved.scope).toBe('personal')
  })
})

/**
 * The card the owner sees first every morning.
 *
 * Its two fields used to be a percent-encoded route and `"<entity_type> <entity_id>"`, which read
 * as `resume resume:/chat?prompt=tasks%20for%20today%3F`. Both halves are asserted here: the label
 * a person recognises, and the self-referential state that produced the doubling.
 */
describe('Start resume label', () => {
  function resumeState(overrides: Record<string, unknown> = {}) {
    return {
      route: null,
      entity_type: null,
      entity_id: null,
      action_state: null,
      timestamp: null,
      metadata: {},
      ...overrides,
    } as Parameters<typeof resolveResumeLabel>[0]
  }

  it('names a chat hand-off by the words the reader typed, decoded', () => {
    const label = resolveResumeLabel(resumeState({ route: '/chat?prompt=tasks%20for%20today%3F' }))

    expect(label.title).toBe('tasks for today?')
    /* User content. No key, because the catalogue must not translate what a person wrote. */
    expect(label.title_key).toBeUndefined()
  })

  it('names an entity resume by the entity’s own name when this request already holds it', () => {
    const label = resolveResumeLabel(
      resumeState({ route: '/tasks/task-7', entity_type: 'task', entity_id: 'task-7' }),
      { task: new Map([['task-7', 'Offsite brief']]), run: new Map() }
    )

    expect(label.title).toBe('Offsite brief')
    expect(label.title_key).toBeUndefined()
  })

  it('falls back to a phrase and a key, never to a path', () => {
    const label = resolveResumeLabel(resumeState({ route: '/settings/billing' }))

    /* The other pole. A route nothing can be derived from yields Start's own copy, and that copy
       crosses the wire as a key so the reader's locale decides the wording. */
    expect(label.title_key).toBe('start.resume.titleFallback')
    expect(label.title).toBe('Last opened')
  })

  it('does not name an entity it could not reach', () => {
    const label = resolveResumeLabel(
      resumeState({ route: '/tasks/task-9', entity_type: 'task', entity_id: 'task-9' }),
      { task: new Map(), run: new Map() }
    )

    expect(label.title_key).toBe('start.resume.titleFallback')
  })

  it('never leaves an escape sequence in a label', () => {
    const label = resolveResumeLabel(
      resumeState({ route: '/chat?prompt=Angebot%20f%C3%BCr%20M%C3%BCller%20GmbH' })
    )

    expect(label.title).toBe('Angebot für Müller GmbH')
  })

  it('drops the resume card’s own kind and id when they were recorded as an entity', () => {
    /* The doubling at its source. An older Start screen posted the card's `kind` and `id` back as
       the entity it had left, so the stored state said the reader had left the resume card — and
       the next morning the card described itself. The writer now posts the real entity; this heals
       what the old one persisted, on the next read, without a migration. */
    const state = normalizeUserStartState({
      version: 'v1',
      resume_state: {
        route: '/chat?prompt=tasks%20for%20today%3F',
        entity_type: 'resume',
        entity_id: 'resume:/chat?prompt=tasks%20for%20today%3F',
      },
    })

    expect(state.resume_state?.entity_type).toBeNull()
    expect(state.resume_state?.entity_id).toBeNull()
    /* The route is the one true thing the old writer recorded, and it is kept. */
    expect(state.resume_state?.route).toBe('/chat?prompt=tasks%20for%20today%3F')
  })

  it('turns the owner’s exact stored state into a name, end to end', () => {
    /* The two assertions above are each true in isolation; a defect lives in their composition.
       This is the row as it was actually stored — written by the old Start screen posting its own
       card back as an entity — read the way the service reads it, and labelled the way the card
       labels it. Before: title `/chat?prompt=tasks%20for%20today%3F`, subtitle
       `resume resume:/chat?prompt=tasks%20for%20today%3F`. */
    const stored = normalizeUserStartState({
      version: 'v1',
      resume_state: {
        route: '/chat?prompt=tasks%20for%20today%3F',
        entity_type: 'resume',
        entity_id: 'resume:/chat?prompt=tasks%20for%20today%3F',
      },
    })

    const label = resolveResumeLabel(stored.resume_state!, { task: new Map(), run: new Map() })

    expect(label.title).toBe('tasks for today?')
    expect(label.title_key).toBeUndefined()
  })

  it('keeps a real entity untouched', () => {
    const state = normalizeUserStartState({
      version: 'v1',
      resume_state: { route: '/tasks/task-7', entity_type: 'task', entity_id: 'task-7' },
    })

    expect(state.resume_state?.entity_type).toBe('task')
    expect(state.resume_state?.entity_id).toBe('task-7')
  })
})

/**
 * The card's second line.
 *
 * It carried the entity type, which named the kind of thing the card already shows — "Chat" under
 * a chat's own subject. It now says where pressing the card goes, and the reason it is not simply
 * the stored route is the reason the card was faulted for in the first place: a bare URL on the
 * first screen of the app.
 */
describe('Start resume route line', () => {
  function resumeState(route: string | null) {
    return {
      route,
      entity_type: null,
      entity_id: null,
      action_state: null,
      timestamp: null,
      metadata: {},
    } as Parameters<typeof resolveResumeRoute>[0]
  }

  it('drops the query string a chat hand-off carries', () => {
    expect(resolveResumeRoute(resumeState('/chat?prompt=tasks%20for%20today%3F'))).toBe('/chat')
    expect(
      resolveResumeRoute(resumeState('/chat?threadId=8f2a1c4e-77bd-4d1f-9a2b-2f9c1d3e4b55'))
    ).toBe('/chat')
  })

  it('keeps a path a reader can read', () => {
    expect(resolveResumeRoute(resumeState('/settings/billing'))).toBe('/settings/billing')
  })

  it('ends the path at the first id instead of stitching around it', () => {
    /* `/tasks/comments` would be a route that does not exist, and a reader would take it for one. */
    expect(resolveResumeRoute(resumeState('/tasks/task-7/comments'))).toBe('/tasks')
    expect(resolveResumeRoute(resumeState('/operations/runs/42'))).toBe('/operations/runs')
  })

  it('says nothing when there is nothing readable to say', () => {
    expect(resolveResumeRoute(resumeState(null))).toBeNull()
    expect(resolveResumeRoute(resumeState('/'))).toBeNull()
    expect(resolveResumeRoute(resumeState('launcher'))).toBeNull()
  })
})
