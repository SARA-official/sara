'use client'

import { useState, type FormEvent } from 'react'
import { useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Input,
  Sheet,
  SheetContent,
  SheetFooter,
  Textarea,
} from '@/design-system'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import type { ContactsGroup } from '@/lib/api/contacts-groups'
import {
  addContactToGroup,
  createContactGroup,
  editContactGroup,
  removeContactFromGroup,
} from '@/lib/api/contacts-groups'
import {
  invalidateContactGroups,
  useContactGroupCatalogue,
  useGroupsOfContact,
  type ContactGroupsLoader,
  type GroupsOfContactLoader,
} from '@/lib/queries/contacts-groups'
import { ReadStatus } from '../data/LinkedSection'
import { type DetailCount, TextAction } from '../DetailBlocks'
import { SubSection } from './RelationshipItems'
import { describeWriteFailure, textValue, type WriteFailure } from './relationshipEditing'
import styles from '../detail.module.css'
import local from './relationships.module.css'

const COPY = 'crm.contactsV2.detail3.relationships'

/**
 * Maintained contact groups on the Relationships tab (owner decision D5).
 *
 * A group is a hand-kept list — no smart filters, nothing derived. Core owns the catalogue, the
 * membership and every count; this component only renders what it returned and refetches after a
 * write (nothing optimistic).
 *
 * Until migration M6 exists Core answers `schema_pending` with an unknown count, and the section
 * says that groups are not set up yet rather than showing an empty list, which would read as
 * "this contact is in no group".
 */

interface GroupsProps {
  read: ContactsV2DetailRead
  contactId: string
  contactName: string
  /** Test seams; production reads `GET /api/contacts/:id/groups` and `/api/contacts/groups`. */
  loadGroups?: GroupsOfContactLoader
  loadCatalogue?: ContactGroupsLoader
}

type Editor =
  | { action: 'add' }
  | { action: 'manage'; group: ContactsGroup }
  | { action: 'remove'; group: ContactsGroup }

export function ContactGroups({
  read,
  contactId,
  contactName,
  loadGroups,
  loadCatalogue,
}: GroupsProps) {
  const t = useTranslations(COPY)
  const [page, setPage] = useState(1)
  const [editor, setEditor] = useState<Editor | null>(null)
  const query = useGroupsOfContact(read, contactId, page, true, loadGroups)
  const data = query.data
  const pending = data?.availability === 'schema_pending'
  const count: DetailCount | null = data
    ? data.count.relation === 'exact'
      ? { value: data.count.value, relation: 'exact' }
      : { value: null, relation: 'unknown' }
    : null
  const canAssign = Boolean(data?.actions.includes('group.assign'))
  const from = (page - 1) * (data?.page_size ?? 25)

  return (
    <SubSection
      label={t('sections.groups')}
      count={count}
      countReason={pending ? t('groups.pendingCount') : undefined}
      note={data && !pending ? t('groups.note') : undefined}
      action={
        canAssign ? (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            iconOnly
            icon="action.create"
            aria-label={t('groups.add')}
            onClick={() => setEditor({ action: 'add' })}
          />
        ) : null
      }
      featureId="contacts.relationships.groups"
    >
      {data ? null : <ReadStatus query={query} hasData={false} />}
      {pending ? <p className={local.empty}>{t('groups.pending')}</p> : null}
      {data && !pending && data.items.length === 0 ? (
        <p className={local.empty}>{t('groups.none')}</p>
      ) : null}
      {data && data.items.length ? (
        <ul className={local.items}>
          {data.items.map((group) => (
            <li className={local.item} key={group.id}>
              <div className={local.itemBody}>
                <span className={local.itemTitle}>{group.name}</span>
                <span className={local.itemMeta}>
                  <span className={local.facts}>
                    <span className={local.fact}>
                      {t('groups.members', { count: group.member_count.value ?? 0 })}
                    </span>
                    {group.owner_name ? (
                      <span className={local.fact}>
                        {t('groups.owner', { name: group.owner_name })}
                      </span>
                    ) : null}
                    {group.archived_at ? (
                      <span className={local.fact}>{t('groups.archived')}</span>
                    ) : null}
                  </span>
                </span>
                {group.description ? <p className={local.itemNote}>{group.description}</p> : null}
              </div>
              <span className={local.itemMenu}>
                {group.capabilities.includes('edit') ? (
                  <Button
                    iconOnly
                    icon="action.edit"
                    variant="ghost"
                    size="2xs"
                    aria-label={t('groups.manage', { name: group.name })}
                    onClick={() => setEditor({ action: 'manage', group })}
                  />
                ) : null}
                {canAssign ? (
                  <Button
                    iconOnly
                    icon="action.delete"
                    variant="ghost"
                    size="2xs"
                    aria-label={t('groups.remove', { name: group.name })}
                    onClick={() => setEditor({ action: 'remove', group })}
                  />
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {data && !pending && data.count.relation === 'exact' && data.count.value > 0 ? (
        <div className={local.pager}>
          <span className={styles.muted}>
            {t('groups.shown', {
              from: data.items.length ? from + 1 : 0,
              to: from + data.items.length,
              count: data.count.value,
            })}
          </span>
          {page > 1 ? (
            <TextAction onClick={() => setPage((current) => Math.max(1, current - 1))}>
              {t('groups.previous')}
            </TextAction>
          ) : null}
          {data.has_more ? (
            <TextAction onClick={() => setPage((current) => current + 1)}>
              {t('groups.next')}
            </TextAction>
          ) : null}
        </div>
      ) : null}
      {editor?.action === 'add' ? (
        <GroupPickerSheet
          read={read}
          contactId={contactId}
          contactName={contactName}
          canCreate={Boolean(data?.actions.includes('group.create'))}
          memberOf={new Set((data?.items ?? []).map((group) => group.id))}
          loadCatalogue={loadCatalogue}
          onClose={() => setEditor(null)}
        />
      ) : null}
      {editor?.action === 'manage' ? (
        <GroupManageSheet
          read={read}
          contactId={contactId}
          group={editor.group}
          onClose={() => setEditor(null)}
        />
      ) : null}
      {editor?.action === 'remove' ? (
        <GroupRemoveDialog
          read={read}
          contactId={contactId}
          contactName={contactName}
          group={editor.group}
          onClose={() => setEditor(null)}
        />
      ) : null}
    </SubSection>
  )
}

/** One write at a time; a failure keeps the form open and says what happened. */
function useGroupSubmit(read: ContactsV2DetailRead, contactId: string, onDone: () => void) {
  const client = useQueryClient()
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<WriteFailure | null>(null)
  async function submit(write: () => Promise<unknown>, close = true) {
    setPending(true)
    setFailure(null)
    try {
      await write()
    } catch (error) {
      setFailure(describeWriteFailure(error))
      setPending(false)
      return false
    }
    await invalidateContactGroups(client, read, [contactId]).catch(() => undefined)
    setPending(false)
    if (close) onDone()
    return true
  }
  return { pending, failure, submit }
}

function Failure({ failure }: { failure: WriteFailure | null }) {
  const t = useTranslations(COPY)
  if (!failure) return null
  return <Alert tone="danger">{t(`errors.${failure.key}`)}</Alert>
}

/**
 * Adds this contact to a group. Core searches and counts the catalogue; a group the contact is
 * already in is listed but cannot be picked, with the reason.
 */
function GroupPickerSheet({
  read,
  contactId,
  contactName,
  canCreate,
  memberOf,
  loadCatalogue,
  onClose,
}: {
  read: ContactsV2DetailRead
  contactId: string
  contactName: string
  canCreate: boolean
  memberOf: Set<string>
  loadCatalogue?: ContactGroupsLoader
  onClose: () => void
}) {
  const t = useTranslations(COPY)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const { pending, failure, submit } = useGroupSubmit(read, contactId, onClose)
  const catalogue = useContactGroupCatalogue(read, { search, page }, true, loadCatalogue)
  const data = catalogue.data
  const schemaPending = data?.availability === 'schema_pending'
  const from = (page - 1) * (data?.page_size ?? 25)

  return (
    <Sheet open onOpenChange={(open) => (open || pending ? undefined : onClose())}>
      <SheetContent
        title={t('groups.addTitle')}
        description={t('groups.addDescription', { name: contactName })}
        closeLabel={t('edit.close')}
        size="sm"
      >
        <div className={local.form}>
          <Failure failure={failure} />
          {schemaPending ? <p className={local.empty}>{t('groups.pending')}</p> : null}
          {data && !schemaPending ? (
            <>
              <Field label={t('groups.search')}>
                <Input
                  size="sm"
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value)
                    setPage(1)
                  }}
                />
              </Field>
              {data.items.length ? (
                <ul className={local.pickerList}>
                  {data.items.map((group) => {
                    const already = memberOf.has(group.id)
                    return (
                      <li key={group.id}>
                        <Button
                          variant="neutral"
                          size="md"
                          align="start"
                          disabled={pending || already || !group.capabilities.includes('assign')}
                          onClick={() => void submit(() => addContactToGroup(contactId, group.id))}
                        >
                          <span className={local.pickerName}>{group.name}</span>
                          <span className={local.pickerNote}>
                            {already
                              ? t('groups.alreadyMember')
                              : t('groups.members', {
                                  count: group.member_count.value ?? 0,
                                })}
                          </span>
                        </Button>
                      </li>
                    )
                  })}
                </ul>
              ) : (
                <p className={local.empty}>{t('groups.noMatches')}</p>
              )}
              <p className={local.formNote}>
                {t('groups.shown', {
                  from: data.items.length ? from + 1 : 0,
                  to: from + data.items.length,
                  count: data.count.value ?? 0,
                })}
              </p>
              <div className={local.pager}>
                {page > 1 ? (
                  <TextAction onClick={() => setPage((current) => Math.max(1, current - 1))}>
                    {t('groups.previous')}
                  </TextAction>
                ) : null}
                {data.has_more ? (
                  <TextAction onClick={() => setPage((current) => current + 1)}>
                    {t('groups.next')}
                  </TextAction>
                ) : null}
              </div>
            </>
          ) : null}
          {canCreate && !schemaPending ? (
            creating ? (
              <form
                className={local.form}
                noValidate
                onSubmit={(event: FormEvent) => {
                  event.preventDefault()
                  if (pending || !name.trim()) return
                  void submit(async () => {
                    const group = await createContactGroup({
                      name: name.trim(),
                      description: textValue(description),
                    })
                    await addContactToGroup(contactId, group.id)
                  })
                }}
              >
                <Field label={t('groups.name')}>
                  <Input
                    size="sm"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    maxLength={120}
                  />
                </Field>
                <Field label={t('groups.description')}>
                  <Textarea
                    size="sm"
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                    maxLength={2000}
                    rows={2}
                  />
                </Field>
                <SheetFooter>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => setCreating(false)}
                  >
                    {t('edit.cancel')}
                  </Button>
                  <Button type="submit" disabled={pending || !name.trim()} loading={pending}>
                    {pending ? t('edit.saving') : t('groups.createAndAdd')}
                  </Button>
                </SheetFooter>
              </form>
            ) : (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={pending}
                onClick={() => setCreating(true)}
              >
                {t('groups.create')}
              </Button>
            )
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  )
}

/** Renames, re-describes, archives or restores one group; the version Core served guards it. */
function GroupManageSheet({
  read,
  contactId,
  group,
  onClose,
}: {
  read: ContactsV2DetailRead
  contactId: string
  group: ContactsGroup
  onClose: () => void
}) {
  const t = useTranslations(COPY)
  const [name, setName] = useState(group.name)
  const [description, setDescription] = useState(group.description ?? '')
  const { pending, failure, submit } = useGroupSubmit(read, contactId, onClose)
  const changed =
    name.trim() !== group.name || textValue(description) !== (group.description ?? null)

  return (
    <Sheet open onOpenChange={(open) => (open || pending ? undefined : onClose())}>
      <SheetContent
        title={t('groups.manageTitle', { name: group.name })}
        description={t('groups.manageDescription')}
        closeLabel={t('edit.close')}
        size="sm"
      >
        <form
          className={local.form}
          noValidate
          onSubmit={(event: FormEvent) => {
            event.preventDefault()
            if (pending || !changed || !name.trim()) return
            void submit(() =>
              editContactGroup(group.id, {
                expected_version: group.version,
                name: name.trim(),
                description: textValue(description),
              })
            )
          }}
        >
          <Failure failure={failure} />
          <Field label={t('groups.name')}>
            <Input
              size="sm"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={120}
            />
          </Field>
          <Field label={t('groups.description')}>
            <Textarea
              size="sm"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={2000}
              rows={3}
            />
          </Field>
          <p className={local.formNote}>
            {group.archived_at ? t('groups.archivedNote') : t('groups.archiveNote')}
          </p>
          <SheetFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={pending}
              onClick={() =>
                void submit(() =>
                  editContactGroup(group.id, {
                    expected_version: group.version,
                    archived: !group.archived_at,
                  })
                )
              }
            >
              {group.archived_at ? t('groups.restore') : t('groups.archive')}
            </Button>
            <Button type="submit" disabled={pending || !changed || !name.trim()} loading={pending}>
              {pending ? t('edit.saving') : t('edit.save')}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  )
}

/** Takes this contact out of one group; the group itself and everyone else in it stay. */
function GroupRemoveDialog({
  read,
  contactId,
  contactName,
  group,
  onClose,
}: {
  read: ContactsV2DetailRead
  contactId: string
  contactName: string
  group: ContactsGroup
  onClose: () => void
}) {
  const t = useTranslations(COPY)
  const { pending, failure, submit } = useGroupSubmit(read, contactId, onClose)
  return (
    <Dialog open onOpenChange={(open) => (open || pending ? undefined : onClose())}>
      <DialogContent
        title={t('groups.removeTitle', { name: group.name })}
        description={t('groups.removeBody', { contact: contactName, name: group.name })}
        closeLabel={t('edit.close')}
      >
        <Failure failure={failure} />
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
            {t('edit.cancel')}
          </Button>
          <Button
            type="button"
            variant="danger"
            disabled={pending}
            loading={pending}
            onClick={() => void submit(() => removeContactFromGroup(contactId, group.id))}
          >
            {t('groups.removeConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
