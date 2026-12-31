import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { routeOwnsScroll } from './route-scroll-ownership'

describe('routeOwnsScroll', () => {
  it('claims the migrated chat route and its nested paths', () => {
    expect(routeOwnsScroll('/chat')).toBe(true)
    expect(routeOwnsScroll('/chat/conversation-1')).toBe(true)
  })

  it('lets DAM keep its library and inspector scroll inside the viewport', () => {
    expect(routeOwnsScroll('/dam')).toBe(true)
    expect(routeOwnsScroll('/dam/assets')).toBe(true)
  })

  it('claims the migrated workspace routes and task paths that redirect into one', () => {
    // `/tasks` is a `workspace` layout: it owns exactly one scroll container and the board scrolls
    // horizontally inside it. Left on the compatibility scroller it would have two, and the sticky
    // toolbar would pin to the wrong one.
    expect(routeOwnsScroll('/tasks')).toBe(true)
    expect(routeOwnsScroll('/work')).toBe(true)
    expect(routeOwnsScroll('/tasks/task-1')).toBe(true)
    expect(routeOwnsScroll('/tasks/new')).toBe(true)
  })

  it('gives the Today design comparison the same scroll model as Today', () => {
    expect(routeOwnsScroll('/today')).toBe(true)
  })

  it('leaves every other route on the compatibility scroller', () => {
    // `/task2` is gone with 6B, and a prefix match must not have claimed it in the first place.
    for (const pathname of ['/', '/settings', '/notes', '/chats', '/chat-history', '/task2']) {
      expect(routeOwnsScroll(pathname)).toBe(false)
    }
    expect(routeOwnsScroll(null)).toBe(false)
    expect(routeOwnsScroll(undefined)).toBe(false)
  })

  it('stays in step with the directories declared migrated', () => {
    const migrated = JSON.parse(
      readFileSync(path.resolve(process.cwd(), 'scripts/migrated-directories.json'), 'utf8')
    ) as { migratedDirectories: string[] }

    expect(migrated.migratedDirectories).toContain('apps/web/src/app/chat')
    expect(migrated.migratedDirectories).toContain('apps/web/src/features/chat')
    expect(migrated.migratedDirectories).toContain('apps/web/src/app/tasks')
    expect(migrated.migratedDirectories).toContain('apps/web/src/features/tasks')
  })
})
