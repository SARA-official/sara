import { describe, expect, it } from 'vitest'
import {
  ContactsContactGroupsSchema,
  ContactsGroupCreateSchema,
  ContactsGroupListQuerySchema,
  ContactsGroupListSchema,
  ContactsGroupMembersSchema,
  ContactsGroupUpdateSchema,
} from './groups'

const id = '00000000-0000-4000-8000-0000000000b1'
const user = '00000000-0000-4000-8000-000000000009'

const group = {
  id,
  name: 'Beirat',
  description: null,
  owner_user_id: user,
  owner_name: 'Ada Lovelace',
  archived_at: null,
  member_count: { value: 7, relation: 'exact' as const },
  version: 3,
  capabilities: ['edit', 'archive', 'assign'],
}

const paged = {
  availability: 'ready' as const,
  reason_code: null,
  items: [group],
  count: { value: 1, relation: 'exact' as const },
  page: 1,
  page_size: 25,
  has_more: false,
}

describe('F-3 group contracts', () => {
  it('accepts a ready catalogue and a schema-pending one with an unknown count', () => {
    expect(
      ContactsGroupListSchema.parse({ ...paged, actions: ['group.create'] }).items
    ).toHaveLength(1)
    const pending = ContactsGroupListSchema.parse({
      availability: 'schema_pending',
      reason_code: 'contact_group_schema_pending',
      items: [],
      count: { value: null, relation: 'unknown' },
      page: 1,
      page_size: 25,
      has_more: false,
      actions: [],
    })
    expect(pending.count).toEqual({ value: null, relation: 'unknown' })
  })

  it('refuses a count that claims an unknown value, so "unknown" can never read as 0', () => {
    expect(
      ContactsGroupListSchema.safeParse({
        ...paged,
        count: { value: 0, relation: 'unknown' },
        actions: [],
      }).success
    ).toBe(false)
  })

  it('carries when and by whom a contact was put in each of its groups', () => {
    const read = ContactsContactGroupsSchema.parse({
      ...paged,
      items: [{ ...group, added_at: '2026-09-10T08:00:00.000Z', added_by: user }],
      actions: ['group.assign', 'group.create'],
    })
    expect(read.items[0]?.added_by).toBe(user)
    expect(ContactsGroupMembersSchema.parse({ ...paged, items: [], group }).group?.name).toBe(
      'Beirat'
    )
  })

  it('trims a name, turns an empty description into "no value", and bounds both', () => {
    expect(ContactsGroupCreateSchema.parse({ name: '  Beirat ', description: '  ' })).toEqual({
      name: 'Beirat',
      description: null,
    })
    expect(ContactsGroupCreateSchema.safeParse({ name: '   ' }).success).toBe(false)
    expect(ContactsGroupCreateSchema.safeParse({ name: 'x'.repeat(121) }).success).toBe(false)
  })

  it('needs the version it read and at least one field to change', () => {
    expect(ContactsGroupUpdateSchema.safeParse({ name: 'Beirat' }).success).toBe(false)
    expect(ContactsGroupUpdateSchema.safeParse({ expected_version: 3 }).success).toBe(false)
    expect(ContactsGroupUpdateSchema.parse({ expected_version: 3, archived: true }).archived).toBe(
      true
    )
  })

  it('reads the catalogue query the way a URL carries it', () => {
    expect(
      ContactsGroupListQuerySchema.parse({ page: '2', page_size: '50', include_archived: 'true' })
    ).toEqual({ page: 2, page_size: 50, include_archived: true })
    // "false" in a query string means no, not `Boolean("false")`.
    expect(ContactsGroupListQuerySchema.parse({ include_archived: 'false' })).toEqual({
      include_archived: false,
    })
    expect(ContactsGroupListQuerySchema.safeParse({ include_archived: 'maybe' }).success).toBe(
      false
    )
    expect(ContactsGroupListQuerySchema.safeParse({ page_size: '500' }).success).toBe(false)
  })
})
