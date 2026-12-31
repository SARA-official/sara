/**
 * The URL is the filter state, so the parser is the thing that has to be total.
 *
 * Every assertion below is about a URL a reader can produce by hand, by editing a link, or by
 * keeping an old bookmark after a value was renamed. None of them may throw, and none of them may
 * render something narrower than the reader asked for while looking unfiltered.
 */

import { describe, expect, it } from 'vitest'

import {
  DEFAULT_TASKS_URL_STATE,
  clearTaskFilters,
  hasActiveTaskFilters,
  parseTasksUrlState,
  serializeTasksUrlState,
  toTaskReadModelQueryPlan,
  toTasksHref,
  withTasksUrlState,
} from '../url-state'

const BOARD_ID = '11111111-1111-4111-8111-111111111111'
const PROFILE_ID = '22222222-2222-4222-8222-222222222222'

function parse(query: string) {
  return parseTasksUrlState(new URLSearchParams(query))
}

describe('parse', () => {
  it('returns the default state for an empty query', () => {
    expect(parse('')).toStrictEqual(DEFAULT_TASKS_URL_STATE)
    expect(parseTasksUrlState(null)).toStrictEqual(DEFAULT_TASKS_URL_STATE)
  })

  it('reads every recognised narrowing', () => {
    const state = parse(
      `view=table&lens=needsMe&status=cancelled&priority=high&board=${BOARD_ID}&q=%20hosting%20&sort=due_date&dir=asc&page=3&size=25`
    )

    expect(state.view).toBe('table')
    expect(state.lens).toBe('needsMe')
    expect(state.status).toBe('cancelled')
    expect(state.priority).toBe('high')
    expect(state.boardId).toBe(BOARD_ID)
    expect(state.search).toBe('hosting')
    expect(state.sort).toBe('due_date')
    expect(state.direction).toBe('asc')
    expect(state.page).toBe(3)
    expect(state.pageSize).toBe(25)
  })

  it('falls back to the default for anything it does not recognise', () => {
    const state = parse(
      'view=kanban&lens=mine&status=archived&priority=urgen&board=not-a-uuid&sort=title_desc&dir=up&page=0&size=5000&task=42'
    )

    expect(state).toStrictEqual(DEFAULT_TASKS_URL_STATE)
  })

  it('treats an empty search as no search rather than as a search for nothing', () => {
    expect(parse('q=%20%20').search).toBeNull()
  })
})

describe('serialize', () => {
  it('writes nothing for the default state', () => {
    expect(toTasksHref(DEFAULT_TASKS_URL_STATE)).toBe('/tasks')
  })

  it('round-trips every non-default value', () => {
    const state = parse(`view=table&lens=agents&priority=urgent&q=hosting&page=4&task=${BOARD_ID}`)

    expect(parseTasksUrlState(serializeTasksUrlState(state))).toStrictEqual(state)
  })

  it('writes only what differs, so two identical views share one link', () => {
    const serialized = serializeTasksUrlState({ ...DEFAULT_TASKS_URL_STATE, view: 'table' })

    expect(serialized.toString()).toBe('view=table')
  })
})

describe('withTasksUrlState', () => {
  it('resets the page when a narrowing changes, because page 4 of a filter is not page 4 of another', () => {
    const state = { ...DEFAULT_TASKS_URL_STATE, page: 4 }

    expect(withTasksUrlState(state, { priority: 'high' }).page).toBe(1)
    expect(withTasksUrlState(state, { search: 'hosting' }).page).toBe(1)
    expect(withTasksUrlState(state, { sort: 'title' }).page).toBe(1)
  })

  it('keeps the page when the page is what changed, and when nothing narrowing did', () => {
    const state = { ...DEFAULT_TASKS_URL_STATE, page: 4 }

    expect(withTasksUrlState(state, { page: 7 }).page).toBe(7)
    expect(withTasksUrlState(state, { view: 'table' }).page).toBe(4)
    expect(withTasksUrlState(state, { taskId: BOARD_ID }).page).toBe(4)
  })
})

describe('filter awareness', () => {
  it('tells a filtered screen from an unfiltered one', () => {
    expect(hasActiveTaskFilters(DEFAULT_TASKS_URL_STATE)).toBe(false)
    expect(hasActiveTaskFilters(parse('q=hosting'))).toBe(true)
    expect(hasActiveTaskFilters(parse('lens=agents'))).toBe(true)
    /* A view or a sort narrows nothing: an empty table is as empty as an empty board. */
    expect(hasActiveTaskFilters(parse('view=table&sort=title'))).toBe(false)
  })

  it('clears the narrowings and keeps the rendering choices', () => {
    const cleared = clearTaskFilters(parse(`view=table&sort=title&q=hosting&board=${BOARD_ID}`))

    expect(cleared.view).toBe('table')
    expect(cleared.sort).toBe('title')
    expect(cleared.search).toBeNull()
    expect(cleared.boardId).toBeNull()
  })
})

describe('read-model query plan', () => {
  it('sends only the parameters the state carries', () => {
    const { query } = toTaskReadModelQueryPlan(parse('q=hosting&priority=high'), {
      userProfileId: null,
    })

    expect(query).toStrictEqual({
      page: 1,
      page_size: 50,
      sort: 'created_at',
      direction: 'desc',
      search: 'hosting',
      priority: 'high',
    })
  })

  it('expresses "needs me" as a parameter when there is a viewer', () => {
    const plan = toTaskReadModelQueryPlan(parse('lens=needsMe'), { userProfileId: PROFILE_ID })

    expect(plan.lensSupported).toBe(true)
    expect(plan.query.assignee_user_profile_id).toBe(PROFILE_ID)
  })

  it('reports "needs me" unsupported rather than showing everyone’s work', () => {
    const plan = toTaskReadModelQueryPlan(parse('lens=needsMe'), { userProfileId: null })

    expect(plan.lensSupported).toBe(false)
    expect(plan.query.assignee_user_profile_id).toBeUndefined()
  })

  it('reports "agents" unsupported: the read model has no assigned-to-any-agent predicate', () => {
    const plan = toTaskReadModelQueryPlan(parse('lens=agents'), { userProfileId: PROFILE_ID })

    expect(plan.lensSupported).toBe(false)
  })
})
