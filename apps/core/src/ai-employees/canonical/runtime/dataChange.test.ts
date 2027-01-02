import { readFileSync } from 'node:fs'
import { buildCanonicalAgentToolCatalog } from '../tools/surfaces/resolver'
import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({ env: {} }))
vi.mock('../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
import { dataChangeSchema, exposedToolSchemas } from '../tools/schemas'
import { decodeDataChange, dataChangeNativeCalls, observedContactVersion } from './dataChange'
import { admitChatRecordChangeCarrier, admitChatExecutionCarrier } from './toolSchemaProjection'
import { listCanonicalAgentToolRegistryEntries, getCanonicalAgentToolNamesForSource } from '../tools/registry'
import type { ChatMessage } from '../../../services/AIService'

const id = '11111111-1111-4111-8111-111111111111'
const company = '22222222-2222-4222-8222-222222222222'
const read: ChatMessage = {role: 'user', content: JSON.stringify({type: 'tool_results', tool_results: [
  {tool: 'workspace_read', status: 'success', payload: {domain:'contact'}, result: JSON.stringify({records:[{ref:`person:${id}`, record_version: 7}]})},
]})}
const discovery = vi.fn(async () => JSON.stringify({formalityEvidence: {sources:[{sourceMailId: company,evidenceRef:'issued-ref'}],hasMore:false}}))
const options = {trustedResults: [read], authorize: () => true, executeNative: discovery, timeZone:'Europe/Vienna'}
const call = (entity: string, fields: Record<string, unknown>, reference?: string, evidence?: unknown) => ({entity, fields, ...(reference ? {reference}:{}), ...(evidence ? {evidence}:{})})

describe('5.48 data.change native field mapping', () => {
  it('keeps custom record writes in the same execute carrier and requires the existing Board write permission', async () => {
    const wire = { id: 'custom', name: 'execute', arguments: { operation: 'data.change', arguments: {
      entity: 'custom_entity_record', fields: { entity_type_id: company, title: 'TEST Lead', value: 5000 },
    } } }
    const authority = { authorizedTools: [{ name: 'board_create' }], loadedTools: [], executeOffered: true, catalogOperations: new Map() }
    const admitted = await admitChatRecordChangeCarrier(wire, authority, options)
    expect(admitted).toEqual([wire])
    const denied = await admitChatRecordChangeCarrier(wire, { ...authority, authorizedTools: [] }, options)
    expect(denied[0]?.validationError?.code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    expect(listCanonicalAgentToolRegistryEntries().some(entry => entry.name === 'custom_entity_record')).toBe(false)
  })

  it.each([
    [call('company',{name:'TEST company',website:'https://test.example'}), 'company_create',{name:'TEST company',website:'https://test.example'}],
    [call('company',{industry:'TEST'},`company:${id}`), 'company_update',{company_id:id,industry:'TEST'}],
    [call('task',{title:'TEST',description:'text'}), 'task_create', {title:'TEST',description:'text'}],
    [call('task',{priority:'high', board_id: company}, `task:${id}`), 'task_update',{task_id:id,priority:'high',board_id:company}],
    [call('task',{description:'TEST changed description'}, `task:${id}`), 'task_update',{task_id:id,description:'TEST changed description'}],
    [call('task',{description:''},id), 'task_update',{task_id:id,description:''}],
    [call('initiative',{status:'archived',replace_quote:'archiviere es'},id), 'initiative_update',{initiative_id:id,status:'archived',replace_quote:'archiviere es'}],
    [call('initiative',{hat_id:company,notes:'TEST moved'},id), 'initiative_update',{initiative_id:id,hat_id:company,notes:'TEST moved'}],
    [call('task',{status:'done'},id), 'task_status_move',{task_ids:[id],status:'done'}],
    [call('contact',{first_name:'TEST'}), 'crm_contact_create',{first_name:'TEST'}],
    [call('contact',{first_name:'TEST', title_before:'DI Dr.', title_after:'MBA', linkedin_url:'https://www.linkedin.com/in/test-178'}), 'crm_contact_create',{first_name:'TEST', title_before:'DI Dr.', title_after:'MBA', linkedin_url:'https://www.linkedin.com/in/test-178'}],
    [call('contact',{title_before:'DI Dr.',title_after:'MBA'},id), 'crm_contact_update',{contact_id:id,title_before:'DI Dr.',title_after:'MBA',record_version:7}],
    [call('contact',{postal_addresses:[{value_raw:'TEST Straße 1, Wien'}]},id), 'crm_contact_update',{contact_id:id,postal_addresses:[{value_raw:'TEST Straße 1, Wien'}],record_version:7}],
    [call('contact',{source_urls:['https://example.test/source']},id), 'crm_contact_update',{contact_id:id,source_urls:['https://example.test/source'],record_version:7}],
    [call('contact',{phone:'123',replace_quote:'Use 123'},`person:${id}`), 'crm_contact_update',{contact_id:id,phone:'123',record_version:7,replacement_intent:[{field:'phone',user_quote:'Use 123'}]}],
    [call('contact',{add_channel:{type:'phone',value:'123'}},id), 'crm_contact_update',{contact_id:id,record_version:7,channel_add:{type:'phone',value_raw:'123'}}],
    [call('contact_company',{company_id:company,role_title:'TEST',department:'TEST'},id), 'crm_contact_update',{contact_id:id,company_link:{action:'link',company_id:company,role_title:'TEST',department:'TEST'}}],
    [call('initiative',{name:'TEST',definition:'text'}), 'initiative_create',{name:'TEST',definition:'text'}],
    [call('initiative',{target_date:'2026-12-01',status:'paused',notes:'text',definition:'text'},id), 'initiative_update',{initiative_id:id,target_date:'2026-12-01',status:'paused',notes:'text',definition:'text'}],
    [call('note',{title:'TEST',initial_markdown:'text'}), 'note_create',{title:'TEST',initial_markdown:'text'}],
    [call('note',{markdown:'text'},`note:${id}`), 'note_append',{record_ref:`note:${id}`,markdown:'text'}],
  ])('maps %j through the same native schema', async (input,name,args) => {
    const result = await dataChangeNativeCalls(input, options)
    expect(result).toEqual([{name, arguments:args}])
    expect(exposedToolSchemas[name as keyof typeof exposedToolSchemas].safeParse(result[0]!.arguments).success).toBe(true)
  })
  it('preserves a resolved child and self-assignment through execute admission', async () => {
    const fields = {title:'TEST child', parent_task_id:company, contact_id:id, assigned_agent_id:id}
    const wire = {id:'child', name:'execute', arguments:{operation:'data.change', arguments:call('task', fields)}}
    const authority = {authorizedTools:[{name:'task_create'}], loadedTools:[], executeOffered:true, catalogOperations:new Map()}
    const admitted = await admitChatRecordChangeCarrier(wire, authority, {...options, agentId:id})
    expect(admitted).toEqual([{id:'child', name:'task_create', arguments:fields}])
    expect(await admitChatRecordChangeCarrier(wire, {...authority, authorizedTools:[]}, {...options, agentId:id}))
      .toEqual([expect.objectContaining({arguments:{}, validationError:expect.objectContaining({code:'CAPABILITY_NOT_LOADED_OR_AUTHORIZED'})})])
  })
  it.each([company, undefined])('refuses assignment without the exact current employee (%s)', async agentId => {
    await expect(dataChangeNativeCalls(call('task',{title:'TEST child', assigned_agent_id:id}), {...options, agentId}))
      .rejects.toMatchObject({code:'DATA_CHANGE_DELEGATION_REQUIRED', message:expect.stringContaining('task_delegate_employee')})
  })
  it.each([call('task',{description:'TEST'},id), call('initiative',{hat_id:company},id)])('requires native authority for %j', async input => {
    await expect(dataChangeNativeCalls(input,{...options,authorize:()=>false})).rejects.toMatchObject({code:'CAPABILITY_NOT_LOADED_OR_AUTHORIZED'})
  })
  it('composes status plus fields as separately admitted native commands, without dropping a field', async () => {
    const result = await dataChangeNativeCalls(call('task',{status:'done',priority:'high'},id), options)
    expect(result).toEqual([{name:'task_update',arguments:{task_id:id,priority:'high'}},{name:'task_status_move',arguments:{task_ids:[id],status:'done'}}])
  })
  it('uses the existing local day conversion for a changed deadline', async () => {
    expect(await dataChangeNativeCalls(call('task',{due_date:'2026-11-07'},id), options))
      .toEqual([{name:'task_update',arguments:{task_id:id,due_date:'2026-11-06T23:00:00.000Z'}}])
  })
  it('maps signature and own-Sent evidence through the existing discovery', async () => {
    const evidence = {mail_id:company,excerpt:'TEST address',proof:'source'}
    const mapped = await dataChangeNativeCalls(call('contact',{address:'TEST address',salutation:'du'},id,evidence),options)
    expect(mapped[0]).toMatchObject({name:'crm_contact_enrich_from_mail',arguments:{contact_id:id,selections:[
      {field:'address',value:'TEST address',kind:'person_signature',sourceMailId:company},
      {field:'formality',value:'du',kind:'owner_sent_formality',evidenceRef:'issued-ref'},
    ]}})
  })
  it('refuses a contact mutation without a version previously read, never refreshes at write time', async () => {
    await expect(dataChangeNativeCalls(call('contact',{phone:'123'},id),{...options,trustedResults:[]})).rejects.toMatchObject({code:'DATA_CHANGE_READ_REQUIRED'})
    expect(observedContactVersion([read],company)).toBe(null)
  })
  it('reads a prior native batch leaf version but never parses arbitrary mail text as a token', () => {
    const result = {reads:[{status:'success',result:JSON.stringify({records:[{ref:`person:${id}`,record_version:9}]})}]}
    const message: ChatMessage = {role:'user',content:JSON.stringify({type:'tool_results',tool_results:[
      {tool:'workspace_read',status:'success',payload:{reads:[{domain:'contact'}]},result:JSON.stringify(result)},
    ]})}
    expect(observedContactVersion([message],id)).toBe(9)
    const foreign: ChatMessage = {role:'user',content:JSON.stringify({type:'tool_results',tool_results:[
      {tool:'workspace_read',status:'success',payload:{domain:'email'},result:JSON.stringify({body:{id,record_version:99}})},
    ]})}
    expect(observedContactVersion([foreign],id)).toBe(null)
    const mixed: ChatMessage = {role:'user',content:JSON.stringify({type:'tool_results',tool_results:[
      {tool:'workspace_read',status:'success',payload:{reads:[{domain:'email'},{domain:'contact'}]},result:JSON.stringify({reads:[
        {status:'success',result:{body:{id,record_version:99}}},
        {status:'success',result:{records:[{ref:`person:${id}`,record_version:9}]}},
      ]})},
    ]})}
    expect(observedContactVersion([mixed],id)).toBe(9)
  })
  it.each([
    call('task',{hat_id:'change forbidden'},id), call('note',{markdown:'wrong create field'}), call('note',{title:'missing content'}),
    call('initiative',{hat_id:'invalid'},id), call('task',{description:null},id),
    call('initiative',{owner_person_id:company},id), call('contact',{address:'no evidence'},id),
    call('contact',{add_channel:{type:'phone',value:'1'},notes:'not isolated'},id),
    call('contact_company',{company_id:company}), call('note',{markdown:'wrong ref'},`task:${id}`),
  ])('refuses wrong-operation/unlisted fields with a named code: %j', async input => {
    expect(dataChangeSchema.safeParse(input).success).toBe(false)
    await expect(dataChangeNativeCalls(input,options)).rejects.toMatchObject({code:'DATA_CHANGE_FIELD_NOT_ALLOWED'})
  })
  it.each([
    call('mail',{body:'never'}), call('event',{title:'never'}),call('company',{name:'never'}),
    call('task',{title:'TEST',to:'foreign'}), call('task',{title:'TEST',send:true}),
    call('task',{title:'TEST',recipient_email:'foreign'}), call('contact',{add_channel:{type:'phone',value:'123',send:true}},id),
    {...call('task',{title:'TEST'}),to:'foreign'}, {...call('task',{title:'TEST'}),operation:'email_draft_create'},
  ])('refuses send-like or out-of-scope input before any adapter: %j', async input => {
    const executeNative = vi.fn()
    await expect(dataChangeNativeCalls(input,{...options,executeNative})).rejects.toMatchObject({code:'DATA_CHANGE_APPROVAL_REQUIRED'})
    expect(executeNative).not.toHaveBeenCalled()
  })
  it('checks current permission even when its data.change contract is loaded', async () => {
    await expect(dataChangeNativeCalls(call('contact',{salutation:'du'},id,{mail_id:company,excerpt:'TEST',proof:'source'}),
      {...options,authorize:()=>false,executeNative:vi.fn()})).rejects.toMatchObject({code:'CAPABILITY_NOT_LOADED_OR_AUTHORIZED'})
  })
  it('admission uses the public contract without loading the hidden native schema', async () => {
    const wire = {id:'wire',name:'execute',arguments:{operation:'data.change',arguments:call('initiative',{notes:'TEST'},id)}}
    const authority = {authorizedTools:[{name:'initiative_update'}],loadedTools:[],executeOffered:true,catalogOperations:new Map()}
    expect(await admitChatRecordChangeCarrier(wire,authority,options)).toMatchObject([{id:'wire',name:'initiative_update',arguments:{initiative_id:id,notes:'TEST'}}])
    const denied = await admitChatRecordChangeCarrier(wire,{...authority,authorizedTools:[]},options)
    expect(denied[0]!.validationError?.code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    expect(admitChatExecutionCarrier({...wire,arguments:{operation:'initiative_update',arguments:{initiative_id:id,notes:'TEST'}}},
      {...authority,loadedTools:['initiative_update']}).validationError).toBeDefined()
    expect(listCanonicalAgentToolRegistryEntries().some(entry=>entry.name==='initiative_update')).toBe(false)
    expect(getCanonicalAgentToolNamesForSource('chat')).toContain('initiative_update')
  })
  it('offers contact creation only as data.change while preserving the current native permission gate', async () => {
    const fields = { first_name: 'TEST', last_name: '1.78', title_before: 'DI Dr.', title_after: 'MBA',
      nickname: 'TEST', gender: 'unknown', formality: 'Sie', preferred_language: 'de',
      email: 'test@example.test', phone: '+43 1 123', role: 'TEST Rolle', tags: { TEST: ['1.78'] },
      linkedin_url: 'https://www.linkedin.com/in/test-178', company_id: company,
      postal_addresses: [{ value_raw: 'TEST Straße 1, Wien' }], source_urls: ['https://example.test/source'] }
    const wire = { id: 'contact', name: 'execute', arguments: { operation: 'data.change', arguments: call('contact', fields) } }
    const authority = { authorizedTools: [{ name: 'crm_contact_create' }], loadedTools: ['crm_contact_create'], executeOffered: true, catalogOperations: new Map() }
    expect(listCanonicalAgentToolRegistryEntries().some(entry => entry.name === 'crm_contact_create')).toBe(false)
    expect(getCanonicalAgentToolNamesForSource('chat')).toContain('crm_contact_create')
    expect(dataChangeSchema.safeParse(wire.arguments.arguments).success).toBe(true)
    const admitted = await admitChatRecordChangeCarrier(wire, authority, options)
    expect(admitted).toMatchObject([{ name: 'crm_contact_create', arguments: fields }])
    expect(admitted[0]?.validationError).toBeUndefined()
    expect((await admitChatRecordChangeCarrier(wire, { ...authority, authorizedTools: [] }, options))[0]?.validationError?.code)
      .toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    for (const direct of [{ id: 'direct', name: 'crm_contact_create', arguments: fields },
      { ...wire, arguments: { operation: 'crm_contact_create', arguments: fields } },
      { id: 'legacy', name: 'capability_use', arguments: { tool_name: 'crm_contact_create', arguments: fields } }]) {
      expect((await admitChatRecordChangeCarrier(direct, authority, options))[0]?.validationError?.code)
        .toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    }
  })
  it('has no send/outbound module imports in the data.change path', () => {
    for (const path of ['dataChange.ts','../tools/executor/dataChangeContactEvidence.ts','../tools/executor/initiativeUpdate.ts']) {
      const source = readFileSync(new URL(path,import.meta.url),'utf8')
      expect(source.match(/(?:from|import\()\s*['"][^'"]*(?:outbound|send|calendar|emailDraft|toolBroker)[^'"]*['"]/gi)).toBe(null)
    }
  })
})

describe('1.78 2a Company inside the existing data.change contract',()=>{
  it('keeps Company native writers internal on Chat while retaining other source catalogs',()=>{
    const tools=[{name:'company_create',description:'Create a company.'},{name:'company_update',description:'Update a company.'},{name:'company_lookup_one',description:'Read a company.'}]
    expect(buildCanonicalAgentToolCatalog(tools).exotic_tools.map(tool=>tool.name)).toEqual(['company_lookup_one'])
    expect(buildCanonicalAgentToolCatalog(tools,'task').exotic_tools.map(tool=>tool.name)).toEqual(tools.map(tool=>tool.name))
  })
  it('admits non-mail field provenance and keeps native Company writers off the Chat catalog',async()=>{
    const args={entity:'company',fields:{name:'TEST company'},field_provenance:{name:{source_ref:'https://test.example/proof',quote_or_reason:'TEST company'}}}
    const trusted:ChatMessage={role:'user',content:JSON.stringify({type:'tool_results',tool_results:[{tool:'web_page_read',status:'success',result:JSON.stringify({url:'https://test.example/proof',text:'TEST company'})}]})}
    const authority={authorizedTools:[{name:'company_create'},{name:'company_update'}],loadedTools:[],executeOffered:true,catalogOperations:new Map()}
    const admitted=await admitChatRecordChangeCarrier({id:'company-call',name:'execute',arguments:{operation:'data.change',arguments:args}},authority,{...options,trustedResults:[trusted]})
    expect(admitted[0]).toMatchObject({name:'company_create',arguments:{name:'TEST company'}})
    expect(admitted[0]?.validationError).toBeUndefined()
    const rejected=admitChatExecutionCarrier({id:'native-call',name:'company_create',arguments:{name:'TEST company'}},{...authority,loadedTools:['company_create']})
    expect(rejected.validationError?.code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
  })
})

it('archives in a step of its own, after the other fields of the same change', async () => {
  const reference = '11111111-1111-4111-8111-111111111111', initiative_id = reference
  expect(await dataChangeNativeCalls({ entity: 'initiative', reference, fields: { status: 'archived', name: 'Neu', replace_quote: 'archiviere es' } }, options)).toEqual([
    { name: 'initiative_update', arguments: { initiative_id, name: 'Neu' } }, { name: 'initiative_update', arguments: { initiative_id, status: 'archived', replace_quote: 'archiviere es' } }])
  expect(await dataChangeNativeCalls({ entity: 'initiative', reference, fields: { status: 'active', replace_quote: 'hol es zurück' } }, options)).toEqual([
    { name: 'initiative_update', arguments: { initiative_id, status: 'active' } }])
})

it('says in a refusal which fields the change could have used, and what archiving a project needs', () => {
  const refusal = (value: unknown) => { try { decodeDataChange(value) } catch (error) { return (error as Error).message } return 'accepted' }
  const reference = '11111111-1111-4111-8111-111111111111'
  expect(refusal({ entity: 'task', reference, fields: { assignee: null } })).toBe(
    // A task change also takes its links, start date, effort and the two reasons.
    'Nothing was changed because "assignee" is unknown in fields (choose from title, description, due_date, priority, status, board_id, assignee_user_profile_id, contact_id, company_id, initiative_id, start_date, effort_minutes, waiting_reason, blocked_reason).')
  expect(refusal({ entity: 'note', reference, fields: { name: 'x' } })).toBe(
    'Nothing was changed because "name" is unknown in fields (choose from markdown, title).')
  expect(refusal({ entity: 'contact', reference, fields: { job_title: 'Boss' } })).toMatch(/"job_title".*role_title/)
  expect(refusal({ entity: 'contact', reference, fields: { replace_quote: 'x' } })).toContain('replace_quote alone does not change a field')
  expect(refusal({ entity: 'task', reference, fields: {} })).toContain('fields is empty')
  expect(refusal({ entity: 'task', reference, fields: { priority: 'wrong' } })).toContain('fields.priority requires "low" or "medium" or "high" or "urgent"')
  expect(refusal({ entity: 'task', reference: 'company:' + reference, fields: { title: 'Review' } })).toContain('wrong type, copy the exact sign from a task read')
  expect(refusal({ entity: 'note', reference, fields: { title: 'New title' } })).toBe('accepted')
  const archived = refusal({ entity: 'initiative', reference, fields: { name: 'x', status: 'archived' } })
  expect(archived).toContain('Archiving a project needs replace_quote, the literal words of the current user message that ask for it.')
  expect(refusal({ entity: 'initiative', reference, fields: { status: 'archived', replace_quote: 'archiviere x' } })).toBe('accepted')
  expect(refusal({ entity: 'initiative', reference, fields: { status: 'paused' } })).toBe('accepted')
  // The other commands ask for a status line.
  expect(decodeDataChange({ entity: 'task', reference, status_message: 'x', fields: { title: 'x', status_message: 'x' } }).fields).toEqual({ title: 'x' })
})
