import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { emailMessageKindSql, emailMessageProviderStateSql } from './MailIdentityService'

const db = new Kysely<any>({ dialect: {
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => new DummyDriver(),
  createIntrospector: instance => new PostgresIntrospector(instance),
  createQueryCompiler: () => new PostgresQueryCompiler(),
} })

describe('materialized mail metadata read contract', () => {
  it('reads a materialized kind without evaluating legacy raw metadata', () => {
    const statement = sql`SELECT ${emailMessageKindSql('message')}`.compile(db).sql
    const [native, fallback] = statement.split('ELSE public.email_message_effective_kind_v1(')
    expect(native).toContain(`WHEN "message"."message_kind" IN ('received','sent','draft','sara_draft') THEN "message"."message_kind"`)
    expect(native).not.toContain('"raw"')
    expect(fallback).toContain('"message"."raw"')
  })

  it('does not trust the historical active default until kind was materialized', () => {
    const statement = sql`SELECT ${emailMessageProviderStateSql('message')}`.compile(db).sql
    const [native, fallback] = statement.split('ELSE public.email_message_effective_provider_state_v1(')
    expect(native).toContain(`WHEN "message"."message_kind" IN ('received','sent','draft','sara_draft')`)
    expect(native).toContain(`AND "message"."provider_state" IN ('active','draft','deleted') THEN "message"."provider_state"`)
    expect(native).not.toContain('"raw"')
    expect(fallback).toContain('"message"."raw"')
  })

  it('keeps affirmative deletion markers ahead of the stored-state branch', () => {
    const statement = sql`SELECT ${emailMessageProviderStateSql('message')}`.compile(db).sql
    const deletionGuard = statement.split("THEN 'deleted'")[0]!
    expect(deletionGuard).toContain('"message"."deleted_at" IS NOT NULL')
    expect(deletionGuard).toContain(`"message"."folder_role"='trash'`)
    expect(deletionGuard).toContain('["TRASH"]')
    expect(deletionGuard).toContain('Deleted')
    expect(deletionGuard).not.toContain('THEN "message"."provider_state"')
  })
})
