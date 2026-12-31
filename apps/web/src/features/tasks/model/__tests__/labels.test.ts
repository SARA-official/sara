/**
 * Priority marks and due tones — both looked up, neither computed.
 *
 * The due-tone test is the one that matters: it proves the tone comes from the backend's labels and
 * not from the date, by giving a task a due date far in the past and no overdue label and requiring
 * the tone to be `normal`. A client that compared dates would fail it, which is the point.
 */

import { describe, expect, it } from 'vitest'

import { TASK_LABEL_ORDER, hasTaskLabel, orderTaskLabels, taskDueTone } from '../due'
import {
  TASK_PRIORITY_KEYS,
  isTaskPriorityKey,
  taskPriorityMark,
  taskPriorityTranslationKey,
} from '../priority'

describe('priority', () => {
  it('draws a mark only where the canon does', () => {
    expect(taskPriorityMark('urgent')).toBe('filled')
    expect(taskPriorityMark('high')).toBe('ring')
    expect(taskPriorityMark('medium')).toBe('none')
    expect(taskPriorityMark('low')).toBe('none')
  })

  it('produces a fully qualified catalogue key', () => {
    expect(taskPriorityTranslationKey('high')).toBe('tasks.priority.high')
  })

  it('narrows an unknown URL value', () => {
    expect(TASK_PRIORITY_KEYS.every(isTaskPriorityKey)).toBe(true)
    expect(isTaskPriorityKey('urgen')).toBe(false)
    expect(isTaskPriorityKey(3)).toBe(false)
  })
})

describe('due tone', () => {
  it('has no tone without a due date', () => {
    expect(taskDueTone(null, ['tasks.labels.overdue'])).toBeNull()
  })

  it('reads the tone from the backend labels, never from the date', () => {
    const longPast = '2001-01-01T00:00:00.000Z'

    expect(taskDueTone(longPast, [])).toBe('normal')
    expect(taskDueTone(longPast, ['tasks.labels.overdue'])).toBe('overdue')
    expect(taskDueTone(longPast, ['tasks.labels.dueSoon'])).toBe('dueSoon')
  })

  it('lets overdue win over due soon, because that is the later claim', () => {
    expect(
      taskDueTone('2026-08-13T00:00:00.000Z', ['tasks.labels.dueSoon', 'tasks.labels.overdue'])
    ).toBe('overdue')
  })
})

describe('label order', () => {
  it('is the contract’s order, not the order the backend happened to send', () => {
    expect(
      orderTaskLabels(['tasks.labels.completed', 'tasks.labels.overdue', 'tasks.labels.urgent'])
    ).toStrictEqual(['tasks.labels.overdue', 'tasks.labels.urgent', 'tasks.labels.completed'])
  })

  it('covers the six labels the contract publishes and no others', () => {
    expect(TASK_LABEL_ORDER).toHaveLength(6)
    expect(hasTaskLabel(TASK_LABEL_ORDER, 'tasks.labels.stopped')).toBe(true)
  })
})
