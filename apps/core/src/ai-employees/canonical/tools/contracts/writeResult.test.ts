import { describe, expect, it, vi } from 'vitest'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
import { isCanonicalBusinessWrite, projectCanonicalWriteResult } from './writeResult'

const project = (value: unknown, tool = 'task_create') => JSON.parse(projectCanonicalWriteResult(tool, {}, JSON.stringify(value)))
const receipt = { status: 'success', execution: { status: 'success' },
  task: { id: 'task-1', title: 'TEST 5.48', status: 'todo' } }
const fields = ['what', 'where', 'id', 'state_after', 'transition']

describe('common canonical write result', () => {
  it.each([
    [{ error_code: 'POLICY_DENIED', detected: { reason: 'tool_not_offered_in_current_run' } }, 'not_offered'],
    [{ error_code: 'SCHEMA_VALIDATION_FAILED', message: 'Invalid payload' }, 'rejected'],
    [{ ...receipt, outcome: 'executed_no_effect', transition: 'activate' }, 'executed_no_effect'],
  ])('keeps the fixed outcome and five receipt keys for %s', (raw, outcome) => {
    const value = project(raw)
    expect(value.outcome).toBe(outcome)
    for (const key of fields) expect(value).toHaveProperty(key)
    expect(value.message).toEqual(expect.any(String))
    if (outcome === 'executed_no_effect') {
      expect(value).toMatchObject({ status: 'executed_no_effect', execution: { status: 'executed_no_effect' }, transition: null })
      expect(value.message).toContain('ohne Wirkung')
      expect(value.message).not.toMatch(/erledigt|angelegt|gespeichert/)
    } else expect(value.code).toEqual(expect.any(String))
  })

  it.each(['SCHEMA_VALIDATION_FAILED', 'NOT_FOUND'])('keeps our own sentence about an argument for %s, no other text', code => {
    const refusal = { error_code: code, message: 'topic_2: expected a declared field.' }
    expect(project({ ...refusal, detected: { argument_refusal: true } }, 'my_topics'))
      .toMatchObject({ outcome: 'rejected', message: refusal.message })
    expect(project({ ...refusal, message: 'relation "x" does not exist' }, 'my_topics').message)
      .toBe('Der Schreibvorgang wurde abgelehnt. Es wurde keine Wirkung bestätigt.')
  })

  it('names the switch location only from an explicit disabled-connection code', () => {
    const disabled = project({ error_code: 'POLICY_DENIED', detected: { write_code: 'CONNECTION_WRITE_ACCESS_DISABLED' } }, 'connected_change_propose')
    expect(disabled).toMatchObject({ outcome: 'not_offered', code: 'CONNECTION_WRITE_ACCESS_DISABLED' })
    expect(disabled.message).toContain('Einstellungen > Verbindungen')
    const unknown = project({ error_code: 'POLICY_DENIED', detected: { write_code: 'WRITE_CAPABILITY_UNAVAILABLE' } }, 'connected_change_propose')
    expect(unknown.outcome).toBe('rejected')
    expect(unknown.message).not.toContain('ausgeschaltet')
    expect(unknown.message).toContain('Einstellungen > Verbindungen')
  })

  it('uses the affected entity receipt and preserves the executor result', () => {
    expect(project(receipt)).toMatchObject({ ...receipt, outcome: 'executed', what: 'task', where: 'task:task-1',
      id: 'task-1', state_after: 'todo', transition: 'activate' })
    // A proposal is not an external execution, even when its preparation succeeded.
    const proposal = project({ status: 'awaiting_confirmation', proposal: { id: 'proposal-1' }, external_write_executed: false }, 'connected_change_propose')
    expect(proposal).not.toHaveProperty('outcome', 'executed')
    expect(proposal.state_after).toBeNull()
  })

  it('projects a real mailbox draft without claiming a send or saving a preview', () => {
    expect(project({ state: 'created', sent: false, draft_id: 'draft-1', draft_ref: 'outbound_draft:draft-1',
      provider_draft: { id: 'provider-draft-1' } }, 'email_draft_create')).toMatchObject({
      what: 'email_message', where: 'outbound_draft:draft-1', id: 'draft-1', state_after: 'draft',
      transition: 'activate', outcome: 'executed', sent: false,
    })
    expect(project({ state: 'replayed', sent: false, draft_id: 'draft-1', provider_draft: { id: 'provider-draft-1' } }, 'email_draft_create'))
      .toMatchObject({ outcome: 'executed_no_effect', transition: null, sent: false })
    const preview = project({ state: 'preview', saved: false, sent: false, mail_compose: { request_id: 'preview-1' } }, 'email_draft_create')
    expect(preview).not.toHaveProperty('outcome', 'executed')
    expect(preview.id).toBeNull()
  })

  it('leaves reads, internal memory passes and own replies outside this contract', () => {
    for (const tool of ['calculate', 'workspace_read', 'memory_commit', 'chat_message_create']) {
      expect(isCanonicalBusinessWrite(tool)).toBe(false)
      const raw = JSON.stringify({ status: 'completed', result: 'unchanged' })
      expect(projectCanonicalWriteResult(tool, {}, raw)).toBe(raw)
    }
    expect(isCanonicalBusinessWrite('task_create')).toBe(true)
    expect(isCanonicalBusinessWrite('planner_report')).toBe(true)
  })
})

describe('5.48 native adapter receipts', () => {
  it.each([
    ['crm_contact_create', {status:'created',contact_id:'contact-1',record_ref:'person:contact-1'}, {}, 'contact-1', 'executed'],
    ['crm_contact_update', {status:'updated',contact_id:'contact-1',company_link:{id:'link-1'}}, {}, 'contact-1', 'executed'],
    ['initiative_create', {status:'created',initiative_id:'initiative-1'}, {}, 'initiative-1', 'executed'],
    ['initiative_update', {status:'updated',initiative_id:'initiative-1',state_after:{status:'paused',notes:'TEST'}}, {}, 'initiative-1', 'executed'],
    ['crm_contact_enrich_from_mail', {status:'completed',contactId:'contact-1',filled:[{field:'address',value:'TEST',auditLogId:'audit-1'}],skipped:[]}, {}, 'contact-1', 'executed'],
    ['crm_contact_enrich_from_mail', {status:'completed',contactId:'contact-1',filled:[],skipped:[{field:'address',reason:'wrong_author'}]}, {}, 'contact-1', 'executed_no_effect'],
  ])('projects %s without inventing an effect', (tool,raw,payload,id,outcome) => {
    const value = JSON.parse(projectCanonicalWriteResult(tool,payload,JSON.stringify(raw)))
    for (const field of fields) expect(value).toHaveProperty(field)
    expect(value).toMatchObject({id,outcome})
    if (outcome === 'executed_no_effect') {
      expect(value.status).toBe('executed_no_effect')
      expect(value.skipped).toEqual([{field:'address',reason:'wrong_author'}])
      expect(value.message).toContain('ohne Wirkung')
    }
  })
  it('never substitutes the operation status for an unobserved lifecycle state', () => {
    expect(JSON.parse(projectCanonicalWriteResult('crm_contact_create',{},JSON.stringify({status:'created',contact_id:'contact-1'}))).state_after).toBe(null)
    expect(JSON.parse(projectCanonicalWriteResult('crm_contact_update',{},JSON.stringify({status:'updated',contact_id:'contact-1',state_after:{record_version:8}}))).state_after).toEqual({record_version:8})
  })
  it('projects the native committed single-task status receipt, preserving failure as failure', () => {
    const payload = {task_ids:['task-1'],status:'done'}
    expect(JSON.parse(projectCanonicalWriteResult('task_status_move',payload,'OK: moved 1 task(s) to done')))
      .toMatchObject({what:'task',id:'task-1',state_after:'done',outcome:'executed'})
    expect(projectCanonicalWriteResult('task_status_move',payload,'NOT_FOUND')).toBe('NOT_FOUND')
  })
})
