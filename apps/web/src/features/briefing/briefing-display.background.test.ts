import { describe, expect, it } from 'vitest'
import { briefingBackgroundIsEmpty } from './briefing-display'

const section = (name: string, payload: unknown) => ({ section: name, payload })
describe('9.8 background briefing section visibility', () => {
  it('is absent when nothing was done, including an unbuilt or zero-count payload', () => {
    expect(briefingBackgroundIsEmpty(section('background', null))).toBe(true)
    expect(briefingBackgroundIsEmpty(section('background', { items: [], background: { total_count: 0 } }))).toBe(true)
  })
  it('stays when confirmed effects, rows or collapsed test rows exist', () => {
    expect(briefingBackgroundIsEmpty(section('background', { items: [], background: { total_count: 3 } }))).toBe(false)
    expect(briefingBackgroundIsEmpty(section('background', { items: [{ ref: 'agent_session_step:1' }] }))).toBe(false)
    expect(briefingBackgroundIsEmpty(section('background', { items: [], test_items: [{ ref: 'x' }] }))).toBe(false)
    expect(briefingBackgroundIsEmpty(section('background', { items: [], collapsed_test_count: 2 }))).toBe(false)
  })
  it('never hides other sections', () => {
    expect(briefingBackgroundIsEmpty(section('tasks', null))).toBe(false)
  })
})
