import { expect, test } from 'vitest'

import { findDemoProductionConnections } from './demoProductionGuard'

test('Demo marker + production DB port 54322 refuses, naming the variable but not the secret', () => {
  const result = findDemoProductionConnections('demo', {
    DATABASE_URL: 'postgresql://u:topsecret@127.0.0.1:54322/postgres',
  })
  expect(result).toHaveLength(1)
  expect(result[0]).toContain('DATABASE_URL')
  expect(result[0]).not.toContain('topsecret')
})

test('Demo marker + production auth port 54321 refuses', () => {
  expect(findDemoProductionConnections('demo', { SUPABASE_URL: 'http://127.0.0.1:54321' })).toHaveLength(1)
})

test('Demo marker + Demo ports 55322/55321 passes', () => {
  expect(
    findDemoProductionConnections('demo', {
      DATABASE_URL: 'postgresql://u:p@127.0.0.1:55322/postgres',
      SUPABASE_URL: 'http://127.0.0.1:55321',
    })
  ).toEqual([])
})

test('non-Demo process on 54322 is not affected', () => {
  expect(findDemoProductionConnections('production', { DATABASE_URL: 'postgresql://u:p@127.0.0.1:54322/x' })).toEqual([])
})
