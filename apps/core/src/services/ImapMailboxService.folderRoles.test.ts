import { describe, expect, it } from 'vitest'
import type { ImapFlow, ListResponse } from 'imapflow'
import { ImapMailboxService, resolveFolderRoles, type ImapFolderDescriptor } from './ImapMailboxService'

describe('IMAP folder role discovery', () => {
  it('uses provider flags and includes every sent folder in the default selection', async () => {
    const folders = [
      {
        path: 'INBOX',
        name: 'INBOX',
        delimiter: '/',
        flags: new Set(['\\HasNoChildren']),
        specialUse: null,
        status: { messages: 10 },
      },
      {
        path: 'Sent Items',
        name: 'Sent Items',
        delimiter: '/',
        flags: new Set(['\\HasNoChildren']),
        specialUse: '\\Sent',
        status: { messages: 0 },
      },
      {
        path: 'Sent Messages',
        name: 'Sent Messages',
        delimiter: '/',
        flags: new Set(['\\Sent', '\\HasNoChildren']),
        specialUse: null,
        status: { messages: 2647 },
      },
      {
        path: 'No Select Sent',
        name: 'No Select Sent',
        delimiter: '/',
        flags: new Set(['\\Sent', '\\NoSelect']),
        specialUse: null,
        status: { messages: 0 },
      },
    ] as unknown as ListResponse[]
    const service = new ImapMailboxService()
    const client = { list: async () => folders } as unknown as ImapFlow

    const discovered = await service.listFolders(client)
    const cached = discovered.map((folder) =>
      folder.role === 'sent' ? { ...folder, role: 'other' as const } : folder
    )
    const selected = service.selectFolders(cached, {
      folderMode: 'default',
      selectedFolderSourceIds: [],
      includeSent: true,
    })

    expect(discovered.map(({ name, role, selectable }) => ({ name, role, selectable }))).toEqual([
      { name: 'INBOX', role: 'inbox', selectable: true },
      { name: 'Sent Items', role: 'sent', selectable: true },
      { name: 'Sent Messages', role: 'sent', selectable: true },
      { name: 'No Select Sent', role: 'sent', selectable: false },
    ])
    expect(selected.map((folder) => folder.path)).toEqual(['INBOX', 'Sent Items', 'Sent Messages'])
  })

  it('does not add sent folders when includeSent is explicitly false', () => {
    const service = new ImapMailboxService()
    const folders: ImapFolderDescriptor[] = [
      {
        source_id: 'INBOX',
        path: 'INBOX',
        name: 'INBOX',
        delimiter: '/',
        selectable: true,
        special_use: null,
        role: 'inbox',
        role_source: null,
        messages: 10,
        uid_next: null,
        uid_validity: null,
        flags: [],
      },
      {
        source_id: 'Sent Messages',
        path: 'Sent Messages',
        name: 'Sent Messages',
        delimiter: '/',
        selectable: true,
        special_use: null,
        role: 'sent',
        role_source: null,
        messages: 2647,
        uid_next: null,
        uid_validity: null,
        flags: ['\\Sent'],
      },
    ]

    expect(
      service.selectFolders(folders, {
        folderMode: 'default',
        selectedFolderSourceIds: [],
        includeSent: false,
      }).map((folder) => folder.path)
    ).toEqual(['INBOX'])
  })
})


describe('IMAP folder roles from full paths', () => {
  const folder = (path: string, overrides: Partial<ImapFolderDescriptor> = {}): ImapFolderDescriptor => ({
    source_id: path, path, name: path.split('.').at(-1)!, delimiter: '.', selectable: true,
    special_use: null, flags: [], role: 'sent', role_source: 'name',
    messages: null, uid_next: null, uid_validity: null, ...overrides,
  })

  it('corrects cached roles using provider metadata and every ancestor before selection', () => {
    const input = [
      folder('Trash.Gesendete Elemente'),
      folder('INBOX.Junk-E-Mail'),
      folder('Deleted Messages'),
      folder('Sent Messages'),
      folder('Gesendete Objekte'),
      folder('INBOX', { role: 'other' }),
      folder('Backup', { flags: ['\\Trash'], selectable: false }),
      folder('Backup.Nested.Sent'),
      folder('Trash.ProviderSent', { special_use: '\\Sent' }),
      folder('Trash'),
    ]
    const resolved = resolveFolderRoles(input)
    expect(resolved.map(({ path, role, role_source }) => [path, role, role_source])).toEqual([
      ['Trash.Gesendete Elemente', 'other', null],
      ['INBOX.Junk-E-Mail', 'junk', 'name'],
      ['Deleted Messages', 'trash', 'name'],
      ['Sent Messages', 'sent', 'name'],
      ['Gesendete Objekte', 'sent', 'name'],
      ['INBOX', 'inbox', 'name'],
      ['Backup', 'trash', 'provider'],
      ['Backup.Nested.Sent', 'other', null],
      ['Trash.ProviderSent', 'sent', 'provider'],
      ['Trash', 'trash', 'name'],
    ])
    expect(input[0].role).toBe('sent')
    expect(resolveFolderRoles(resolved)).toEqual(resolved)
    expect(new ImapMailboxService().selectFolders(input, {
      folderMode: 'default', selectedFolderSourceIds: [], includeSent: true,
    }).map(({ path }) => path)).toEqual(['Sent Messages', 'Gesendete Objekte', 'Trash.ProviderSent', 'INBOX', 'INBOX.Junk-E-Mail'])
  })

  it('includes junk last in all mode while retaining trash exclusion', () => {
    const input = [folder('Junk'), folder('Trash'), folder('INBOX'), folder('Archive')]
    expect(new ImapMailboxService().selectFolders(input, {
      folderMode: 'all', selectedFolderSourceIds: [], includeSent: true,
    }).map(({ path }) => path)).toEqual(['INBOX', 'Archive', 'Junk'])
  })

  it('includes junk in selected mode only when explicitly selected', () => {
    const input = [folder('INBOX'), folder('Junk')]
    const service = new ImapMailboxService()
    const selection = { folderMode: 'selected' as const, selectedFolderSourceIds: ['INBOX'], includeSent: true }
    expect(service.selectFolders(input, selection).map(({ path }) => path)).toEqual(['INBOX'])
    expect(service.selectFolders(input, { ...selection, selectedFolderSourceIds: ['INBOX', 'Junk'] })
      .map(({ path }) => path)).toEqual(['INBOX', 'Junk'])
  })

  it('retains the default fallback before junk when no primary folders exist', () => {
    const input = [folder('Junk'), folder('Archive')]
    expect(new ImapMailboxService().selectFolders(input, {
      folderMode: 'default', selectedFolderSourceIds: [], includeSent: true,
    }).map(({ path }) => path)).toEqual(['Archive', 'Junk'])
  })

  it.each([
    ['INBOX.Sent', 'sent'], ['Junk.Drafts', 'other'],
    ['INBOX.Trash.Nested.Sent', 'other'], ['Gelöschte Objekte', 'trash'],
    ['gelöschte elemente', 'trash'], ['Deleted Items', 'trash'],
    ['JUNK E-MAIL', 'junk'], ['Archiv', 'other'], ['Archive', 'other'],
  ])('resolves %s as %s without a stored parent', (path, role) => {
    expect(resolveFolderRoles([folder(path)])[0].role).toBe(role)
  })

  it('honors the provider delimiter and gives SPECIAL-USE priority over flags and names', () => {
    const resolved = resolveFolderRoles([
      folder('Trash/Sent Messages', { delimiter: '/' }),
      folder('Trash/Sent', { delimiter: '/', special_use: '\\Junk', flags: ['\\Sent'] }),
      folder('Everything', { special_use: '\\All' }),
    ])
    expect(resolved.map(({ role, role_source }) => [role, role_source])).toEqual([
      ['other', null], ['junk', 'provider'], ['archive', 'provider'],
    ])
  })
})
