import { describe, expect, it } from 'vitest'

import { toTaskPageView } from '../../../model/read-model'
import { countTasksWithAgent, isWholeResultLoaded, taskBalanceView } from '../balance-footer'
import { mixedTaskItems, taskPage } from './props'

describe('the balance line', () => {
  it('reports the published total, never the length of the loaded page', () => {
    const view = toTaskPageView(taskPage(mixedTaskItems(), { total: 412, total_pages: 9 }))

    expect(taskBalanceView(view.items, view.pageInfo).total).toBe(412)
    expect(view.items).toHaveLength(3)
  })

  it('withholds the agent count while the loaded page is a sample of the result', () => {
    const view = toTaskPageView(
      taskPage(mixedTaskItems(), { total: 412, total_pages: 9, has_next_page: true })
    )

    expect(taskBalanceView(view.items, view.pageInfo).withAgent).toBeNull()
  })

  it('counts the agents once the loaded page provably is the whole result', () => {
    const view = toTaskPageView(taskPage(mixedTaskItems()))

    expect(isWholeResultLoaded(view.items, view.pageInfo)).toBe(true)
    expect(taskBalanceView(view.items, view.pageInfo).withAgent).toBe(1)
  })

  it('does not trust a page count that disagrees with the rows delivered', () => {
    const view = toTaskPageView(taskPage(mixedTaskItems(), { total: 9, total_pages: 1 }))

    expect(isWholeResultLoaded(view.items, view.pageInfo)).toBe(false)
    expect(taskBalanceView(view.items, view.pageInfo).withAgent).toBeNull()
  })

  it('reads the assignee kind the backend published and infers nothing', () => {
    const view = toTaskPageView(taskPage(mixedTaskItems()))

    expect(countTasksWithAgent(view.items)).toBe(1)
  })

  it('never produces a "needs you" number, because no viewer identity exists here', () => {
    const view = toTaskPageView(taskPage(mixedTaskItems()))

    expect(taskBalanceView(view.items, view.pageInfo).needsYou).toBeNull()
  })
})
