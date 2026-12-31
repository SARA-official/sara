import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../../config/database'
import { executeCanonicalAgentTool } from '../../../ai-employees/canonical/tools/executor'
import {
  cleanupTenant,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  scopedFixtureWrite,
  id,
} from '../../heartbeat/test-fixtures'

const tenantId = id()
const otherTenantId = id()
const userId = id()
const agentId = id()
const hatId = id()
const accountId = id()

let db: Kysely<Database>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function runTool(toolName: any, payload: unknown, tenant = tenantId) {
  const raw = await executeCanonicalAgentTool(
    {
      tenantId: tenant,
      userId,
      agentId,
      toolName,
      payload,
    },
    db as any
  )
  return JSON.parse(raw)
}

async function cleanupSourceRows(db: Kysely<Database>) {
  await db.deleteFrom('prepared_object_projection').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('prepared_object_metadata').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('object_ref').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('asset_processing_jobs').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('email_contact_link').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('email_attachment').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('email_message').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('email_thread').where('tenant_id', '=', tenantId).execute()
  await db
    .deleteFrom('calendar_attendee')
    .where('email', '=', 'calendar-detail@example.test')
    .execute()
  await db.deleteFrom('calendar_event').where('tenant_id', '=', tenantId).execute()
  await sql`DELETE FROM agent_todos todo USING agent_runs run WHERE todo.run_id = run.id AND run.tenant_id = ${tenantId}`.execute(
    db
  )
  await db.deleteFrom('agent_runs').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('ai_proposal').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('interaction').where('tenant_id', '=', tenantId).execute()
  await sql`DELETE FROM initiative_goal_current current USING initiative_goal goal WHERE current.goal_id = goal.id AND goal.tenant_id = ${tenantId}`.execute(
    db
  )
  await db.deleteFrom('initiative_deliverable').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('initiative_goal').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('metric_registry').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('initiative').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('task_subtask').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('task').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('note_links').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('note_versions').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('notes').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('assets').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('contact_company').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('contact').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('company').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('hats').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('integration_account').where('tenant_id', '=', tenantId).execute()
}

async function seedBase() {
  await ensureTenant(db, tenantId)
  await ensureTenant(db, otherTenantId)
  await createIntegrationAccount(db, {
    tenantId,
    userId,
    accountId,
    provider: 'google',
  })

  await db
    .insertInto('hats')
    .values({
      id: hatId,
      tenant_id: tenantId,
      name: 'Source Detail Tests',
      description: 'Canonical agent runtime source detail tests',
      links: {},
      icon: 'test',
      color: '#005f5b',
      sort_order: 1,
      prompt_fragment: null,
      is_default: false,
      is_system: false,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('agent')
    .values({
      id: agentId,
      name: 'Source Detail Agent',
      agent_key: `source-detail-${agentId.slice(0, 8)}`,
      display_name: 'Source Detail Agent',
      role: 'planner',
      capabilities: {},
      active_projects: {},
      tenant_id: tenantId,
      status: 'active',
      default_role_id: null,
      policy_id: null,
      personality_profile_id: null,
      llm_profile_id: null,
      created_by: 'system',
      hat_id: hatId,
      avatar_url: null,
      prompt_fragment: null,
      department: null,
      role_name: null,
      reports_to_role_name: null,
      presence: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()
}

function seedDetailObjects() {
  return scopedFixtureWrite(db, tenantId, seedScopedDetails)
}

async function seedScopedDetails(db: Kysely<Database>) {
  const assetText = 'SOURCE_DETAIL_TEXT INVOICE_REF_42 '.repeat(80)
  const ids = {
    taskId: id(),
    subtaskId: id(),
    noteId: id(),
    assetId: id(),
    assetVersionId: id(),
    companyId: id(),
    contactId: id(),
    contactCompanyId: id(),
    emailThreadId: id(),
    emailMessageId: id(),
    emailAttachmentId: id(),
    initiativeId: id(),
    metricId: id(),
    goalId: id(),
    deliverableId: id(),
    interactionId: id(),
    proposalId: id(),
    runId: id(),
    todoId: id(),
  }

  await db
    .insertInto('company')
    .values({
      id: ids.companyId,
      tenant_id: tenantId,
      name: 'Source Detail Company',
      industry: 'Testing',
      website: 'https://source-detail.example.test',
      size: '1-10',
      contacts: jsonb({}),
      metadata: jsonb({ tier: 'test' }),
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('contact')
    .values({
      id: ids.contactId,
      tenant_id: tenantId,
      first_name: 'Ada',
      last_name: 'Lovelace',
      formality: 'Sie',
      contacts: jsonb({ email: 'ada@example.test' }),
      notes: null,
      metadata: jsonb({}),
      tags: jsonb({}),
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('contact_company')
    .values({
      id: ids.contactCompanyId,
      tenant_id: tenantId,
      contact_id: ids.contactId,
      company_id: ids.companyId,
      role_title: 'Analyst',
      department: 'Finance',
      email: 'ada.finance@example.test',
      phone: null,
      is_primary: true,
      is_current: true,
      started_at: null,
      ended_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('task')
    .values({
      id: ids.taskId,
      tenant_id: tenantId,
      title: 'Source detail task',
      description: 'Task description is intentionally available through task_lookup_one.',
      status: 'todo',
      priority: 'high',
      due_date: new Date(Date.now() + 86_400_000),
      person_id: null,
      company_id: ids.companyId,
      project_id: null,
      initiative_id: null,
      hat_id: hatId,
      assignee_user_profile_id: null,
      assigned_agent_id: null,
      created_by_user_profile_id: null,
      created_by_agent_id: null,
      agent_loop_version: 'test',
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('task_subtask')
    .values({
      id: ids.subtaskId,
      tenant_id: tenantId,
      task_id: ids.taskId,
      title: 'Source detail subtask',
      completed: false,
      status: 'pending',
      blocked_reason: null,
      sort_order: 0,
      assignee_user_profile_id: null,
      due_date: null,
      started_at: null,
      completed_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('assets')
    .values({
      id: ids.assetId,
      tenant_id: tenantId,
      owner_id: userId,
      title: 'Source detail asset',
      description: 'Asset metadata description',
      original_filename: 'source-detail.pdf',
      mime: 'application/pdf',
      size_bytes: 120,
      read_only: false,
      no_ai_usage: false,
      current_version: 1,
      status: 'ready',
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('asset_versions')
    .values({
      id: ids.assetVersionId,
      asset_id: ids.assetId,
      version_number: 1,
      storage_bucket: 'assets',
      storage_path: `tests/source-detail-${ids.assetId}.pdf`,
      filename: 'source-detail.pdf',
      mime: 'application/pdf',
      size_bytes: 120,
      checksum: null,
      metadata: jsonb({}),
      status: 'ready',
      created_by: userId,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('asset_text')
    .values({
      asset_version_id: ids.assetVersionId,
      text_plain: assetText,
      text_source: 'pdf_native',
      confidence: 1,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('asset_text_segment')
    .values({
      tenant_id: tenantId,
      asset_id: ids.assetId,
      asset_version_id: ids.assetVersionId,
      segment_index: 0,
      segment_kind: 'document',
      text_exact: assetText,
      text_search: assetText.toLowerCase(),
      char_start: 0,
      char_end: assetText.length,
      page_number: 1,
      sheet_name: null,
      row_start: null,
      row_end: null,
      extraction_version: 'asset_text.v1',
      content_hash: 'a'.repeat(64),
      metadata_json: jsonb({ text_source: 'pdf_native', coverage_status: 'complete' }),
    } as any)
    .execute()

  await db
    .insertInto('asset_entity_links')
    .values([
      {
        id: id(),
        asset_id: ids.assetId,
        entity_type: 'contact',
        entity_id: ids.contactId,
        created_at: new Date(),
      },
      {
        id: id(),
        asset_id: ids.assetId,
        entity_type: 'company',
        entity_id: ids.companyId,
        created_at: new Date(),
      },
    ] as any)
    .execute()

  await db
    .insertInto('asset_sources')
    .values({
      id: id(),
      asset_id: ids.assetId,
      source_provider: 'google',
      source_account_id: accountId,
      source_object_id: `provider-attachment-${ids.assetId}`,
      source_parent_type: 'email_message',
      source_parent_id: ids.emailMessageId,
      created_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('email_thread')
    .values({
      id: ids.emailThreadId,
      tenant_id: tenantId,
      user_id: userId,
      source_provider: 'google',
      source_account_id: accountId,
      source_object_id: `thread-${ids.emailThreadId}`,
      subject_norm: 'Source detail invoice thread',
      last_message_at: new Date(),
      message_count: 1,
      source_etag: null,
      source_last_modified_at: null,
      raw: jsonb({}),
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('email_message')
    .values({
      id: ids.emailMessageId,
      tenant_id: tenantId,
      user_id: userId,
      thread_id: ids.emailThreadId,
      source_provider: 'google',
      source_account_id: accountId,
      source_object_id: `message-${ids.emailMessageId}`,
      message_id_header: `<${ids.emailMessageId}@example.test>`,
      from_addr: jsonb({ email: 'ada@example.test', name: 'Ada Lovelace' }),
      to_addrs: jsonb([{ email: 'user@example.test', name: 'User' }]),
      cc_addrs: jsonb([]),
      bcc_addrs: jsonb([]),
      reply_to_addrs: jsonb([]),
      subject: 'Source detail invoice attached',
      snippet: 'Invoice PDF attached',
      body_text: 'Please see attached invoice.',
      body_html: null,
      sent_at: new Date(),
      received_at: new Date(),
      direction: 'inbound',
      flags: jsonb({}),
      raw_headers: jsonb({}),
      raw: jsonb({}),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('email_attachment')
    .values({
      id: ids.emailAttachmentId,
      tenant_id: tenantId,
      user_id: userId,
      email_message_id: ids.emailMessageId,
      source_provider: 'google',
      source_account_id: accountId,
      source_object_id: `attachment-${ids.emailAttachmentId}`,
      filename: 'source-detail.pdf',
      mime_type: 'application/pdf',
      size_bytes: 120,
      asset_id: ids.assetId,
      asset_version_id: ids.assetVersionId,
      dam_ingest_status: 'ready',
      dam_error: null,
      is_inline: false,
      content_id: null,
      disposition: 'attachment',
      provider_part_id: null,
      source_etag: null,
      source_last_modified_at: null,
      raw: jsonb({}),
      created_at: new Date(),
      ingested_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('email_contact_link')
    .values({
      tenant_id: tenantId,
      email_message_id: ids.emailMessageId,
      contact_id: ids.contactId,
      link_role: 'from',
      link_source: 'test',
      confidence: 1,
      created_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('notes')
    .values({
      id: ids.noteId,
      tenant_id: tenantId,
      owner_id: userId,
      title: 'Source detail note',
      status: 'active',
      pinned: false,
      note_folder_id: null,
      current_asset_id: ids.assetId,
      current_asset_version_id: ids.assetVersionId,
      preview_text: 'NOTE_BODY_SHOULD_NOT_APPEAR',
      word_count: 4,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('note_versions')
    .values({
      id: id(),
      tenant_id: tenantId,
      note_id: ids.noteId,
      asset_version_id: ids.assetVersionId,
      version_number: 1,
      is_checkpoint: false,
      checkpoint_label: null,
      checkpoint_note: null,
      created_by: userId,
      created_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('initiative')
    .values({
      id: ids.initiativeId,
      tenant_id: tenantId,
      hat_id: hatId,
      name: 'Source detail initiative',
      code: 'SD',
      definition: 'Exercise source detail tools',
      status: 'active',
      type: 'standard',
      owner_person_id: null,
      lead_agent_id: null,
      strategic_theme_id: null,
      start_date: null,
      target_date: null,
      estimated_weeks: 1,
      notes: 'Initiative source note',
      mission_title: null,
      mission_statement: null,
      mission_success_criteria: jsonb({}),
      mission_support_mode: null,
      mission_energy_profile: null,
      budget_planned: null,
      resource_alloc_pct: null,
      kpi_snapshot_json: jsonb({}),
      end_date: null,
      budget_external: null,
      budget_internal: null,
      budget_tokens: null,
      kpi_json: jsonb({}),
      risk_level: 'low',
      priority: 1,
      created_at: new Date(),
      updated_at: new Date(),
      archived_at: null,
    } as any)
    .execute()

  await db
    .insertInto('metric_registry')
    .values({
      id: ids.metricId,
      tenant_id: tenantId,
      key: `source_detail_${ids.metricId.slice(0, 8)}`,
      label: 'Source detail count',
      unit: null,
      value_type: 'number',
      source: 'test',
      created_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('initiative_goal')
    .values({
      id: ids.goalId,
      tenant_id: tenantId,
      hat_id: hatId,
      initiative_id: ids.initiativeId,
      title: 'Source detail goal',
      status: 'active',
      priority: 1,
      start_date: null,
      end_date: null,
      metric_id: ids.metricId,
      target_value: '1',
      notes: 'Goal source note',
      mission_title: null,
      mission_statement: null,
      mission_success_criteria: jsonb({}),
      mission_next_move: null,
      mission_support_mode: null,
      mission_energy_profile: null,
      archived_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('initiative_goal_current')
    .values({
      goal_id: ids.goalId,
      current_value: '0',
      updated_at: new Date(),
      updated_by: userId,
    } as any)
    .execute()

  await db
    .insertInto('initiative_deliverable')
    .values({
      id: ids.deliverableId,
      tenant_id: tenantId,
      initiative_id: ids.initiativeId,
      title: 'Source detail deliverable',
      description: 'Deliverable source description',
      status: 'planned',
      due_date: null,
      owner_person_id: null,
      owner_agent_id: null,
      sort_order: 1,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('interaction')
    .values({
      id: ids.interactionId,
      tenant_id: tenantId,
      hat_id: hatId,
      person_id: null,
      project_id: null,
      external_id: null,
      channel: 'other',
      channel_thread_key: null,
      direction: 'inbound',
      subject: 'Source detail proposal interaction',
      status: 'active',
      metadata: jsonb({}),
      timestamp_start: new Date(),
      timestamp_end: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('ai_proposal')
    .values({
      id: ids.proposalId,
      interaction_id: ids.interactionId,
      agent_id: agentId,
      person_id: null,
      project_id: null,
      hat_id: hatId,
      type: 'next_action',
      status: 'proposed',
      title: 'Source detail proposal',
      summary: 'Proposal summary',
      original_text: 'RAW_PROPOSAL_TEXT_SHOULD_NOT_APPEAR',
      final_text: null,
      actions: jsonb({ items: [{ type: 'noop' }] }),
      plan: jsonb({ steps: ['inspect'] }),
      source_automation_run_id: null,
      auto_execute: false,
      was_edited: false,
      feedback_notes: null,
      cost_tokens: 10,
      performance_metrics: jsonb({ volatile: true }),
      accepted_at: null,
      executed_at: null,
      tenant_id: tenantId,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('agent_runs')
    .values({
      id: ids.runId,
      tenant_id: tenantId,
      created_by: userId,
      goal: 'Source detail run',
      status: 'planning',
      hat_id: hatId,
      acting_agent_id: null,
      current_step: 0,
      max_steps: 10,
      memory_context: jsonb({}),
      total_cost_microcents: 0,
      budget_limit_microcents: 0,
      lease_owner: null,
      lease_expires_at: null,
      config_hash: null,
      input_hash: null,
      replay_of_run_id: null,
      inputs_snapshot: jsonb({}),
      outputs_summary: jsonb({}),
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('agent_todos')
    .values({
      id: ids.todoId,
      run_id: ids.runId,
      description: 'Source detail todo',
      status: 'pending',
      dependency_ids: [],
      assigned_agent_id: agentId,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  return ids
}

describe('Canonical agent runtime source/detail read tools', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await scopedFixtureWrite(db, tenantId, cleanupSourceRows)
    await seedBase()
  })

  afterAll(async () => {
    await scopedFixtureWrite(db, tenantId, cleanupSourceRows)
    await cleanupTenant(db, tenantId)
    await cleanupTenant(db, otherTenantId)
    await db.destroy()
  })

  it('reads each implemented source/detail tool with read-only source policy flags', async () => {
    const ids = await seedDetailObjects()
    const cases: Array<{ tool: any; payload: Record<string, string>; path: string }> = [
      { tool: 'task_lookup_one', payload: { task_id: ids.taskId }, path: 'task' },
      { tool: 'note_lookup_one', payload: { note_id: ids.noteId }, path: 'note' },
      { tool: 'document_lookup_one', payload: { asset_id: ids.assetId }, path: 'asset' },
      { tool: 'company_lookup_one', payload: { company_id: ids.companyId }, path: 'company' },
      {
        tool: 'initiative_lookup_one',
        payload: { initiative_id: ids.initiativeId },
        path: 'initiative',
      },
      {
        tool: 'initiative_goal_lookup_one',
        payload: { initiative_goal_id: ids.goalId },
        path: 'initiative_goal',
      },
      {
        tool: 'initiative_deliverable_lookup_one',
        payload: { initiative_deliverable_id: ids.deliverableId },
        path: 'initiative_deliverable',
      },
      { tool: 'ai_proposal_lookup_one', payload: { proposal_id: ids.proposalId }, path: 'proposal' },
      {
        tool: 'employee_work_item_lookup_one',
        payload: { agent_todo_id: ids.todoId },
        path: 'agent_todo',
      },
    ]

    for (const item of cases) {
      const result = await runTool(item.tool, item.payload)
      expect(result.source_policy).toMatchObject({
        raw_source_inspected: true,
        raw_bodies_included: false,
        prompt_1_executed: false,
        prompt_2_executed: false,
      })
      expect(result[item.path]).toBeTruthy()
    }
  })

  it('keeps a run todo with the requesting person inside a workspace', async () => {
    const { todoId } = await seedDetailObjects()
    for (const actor of [id(), null]) {
      const result = await executeCanonicalAgentTool({
        tenantId, userId: actor, agentId, toolName: 'employee_work_item_lookup_one',
        payload: { agent_todo_id: todoId },
      }, db as any)
      expect(JSON.parse(result)).toMatchObject({ error_code: 'NOT_FOUND' })
    }
  })

  it('keeps note/asset/proposal raw text out unless the strict asset text tool is used', async () => {
    const ids = await seedDetailObjects()

    const note = await runTool('note_lookup_one', { note_id: ids.noteId })
    expect(JSON.stringify(note)).not.toContain('NOTE_BODY_SHOULD_NOT_APPEAR')

    const asset = await runTool('document_lookup_one', { asset_id: ids.assetId })
    expect(asset.extracted_text.exists).toBe(true)
    expect(JSON.stringify(asset)).not.toContain('SOURCE_DETAIL_TEXT')

    const proposal = await runTool('ai_proposal_lookup_one', { proposal_id: ids.proposalId })
    expect(proposal.proposal.original_text_present).toBe(true)
    expect(JSON.stringify(proposal)).not.toContain('RAW_PROPOSAL_TEXT_SHOULD_NOT_APPEAR')

    const text = await runTool('document_text_read', {
      asset_id: ids.assetId,
      max_chars: 500,
      purpose: 'Verify bounded text read policy.',
    })
    expect(text.source_policy).toMatchObject({
      raw_file_text_included: true,
      prompt_1_executed: false,
      prompt_2_executed: false,
    })
    expect(text.text_excerpt).toContain('SOURCE_DETAIL_TEXT')
    expect(text.access.truncated).toBe(true)
  })

  it('searches selected asset text in one tenant-scoped batch with segment provenance', async () => {
    const ids = await seedDetailObjects()

    const result = await runTool('document_text_search', {
      assets: [
        {
          asset_id: ids.assetId,
          asset_version_id: ids.assetVersionId,
        },
      ],
      query: 'INVOICE_REF_42',
      limit: 10,
    })

    expect(result.coverage).toMatchObject({
      requested_assets: 1,
      accessible_assets: 1,
      indexed_assets: 1,
      matched_assets: 1,
      excluded_assets: [],
      unindexed_assets: [],
    })
    expect(result.pagination).toMatchObject({
      returned: 1,
      has_more: false,
      next_cursor: null,
    })
    expect(result.matches[0]).toMatchObject({
      asset_id: ids.assetId,
      asset_version_id: ids.assetVersionId,
      filename: 'source-detail.pdf',
      provenance: {
        segment_index: 0,
        segment_kind: 'document',
        page_number: 1,
      },
    })
    expect(result.matches[0].excerpt).toContain('<match>INVOICE_REF_42</match>')
  })

  it('reports empty asset_text rows as not readable for asset text lookup', async () => {
    const ids = await seedDetailObjects()

    await db
      .updateTable('asset_text')
      .set({
        text_plain: '',
        text_source: 'ocr',
        confidence: null,
        updated_at: new Date(),
      })
      .where('asset_version_id', '=', ids.assetVersionId)
      .execute()
    await db
      .insertInto('asset_text_extraction_attempt')
      .values({
        tenant_id: tenantId,
        asset_id: ids.assetId,
        asset_version_id: ids.assetVersionId,
        asset_processing_job_id: null,
        source: 'ocr',
        status: 'completed_empty',
        quality_state: 'completed_empty',
        char_count: 0,
        normalized_char_count: 0,
        page_count: 1,
        confidence: null,
        warnings_json: jsonb(['extraction_completed_empty']),
        errors_json: jsonb([]),
        metadata: jsonb({ engine: 'poppler+tesseract' }),
        started_at: new Date(),
        finished_at: new Date(),
        created_at: new Date(),
      } as any)
      .execute()

    const asset = await runTool('document_lookup_one', { asset_id: ids.assetId })
    expect(asset.extracted_text).toMatchObject({
      exists: false,
      row_exists: true,
      text_exists: false,
      text_empty: true,
      readable_for_ai: false,
      char_count: 0,
      normalized_char_count: 0,
      extraction_quality: 'completed_empty',
      warnings: ['extraction_completed_empty'],
    })

    const text = await runTool('document_text_read', {
      asset_id: ids.assetId,
      max_chars: 500,
      purpose: 'Verify empty text reporting.',
    })
    expect(text.source_policy.raw_file_text_included).toBe(false)
    expect(text.access).toMatchObject({
      full_text_char_count: 0,
      normalized_char_count: 0,
      text_exists: false,
      text_empty: true,
      readable_for_ai: false,
      extraction_quality: 'completed_empty',
      warnings: ['extraction_completed_empty'],
      truncated: false,
    })
    expect(text.text_excerpt).toBe('')
  })

  it('discovers PDF assets by text, names, email connections, and source provenance', async () => {
    const ids = await seedDetailObjects()

    const byText = await runTool('document_find', {
      document_type: 'pdf',
      query: 'INVOICE_REF_42',
      limit: 5,
    })
    expect(byText.results[0].asset.id).toBe(ids.assetId)
    expect(byText.results[0].extracted_text.readable_for_ai).toBe(true)
    expect(byText.results[0].match.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          evidence_type: 'extracted_text_match',
          source_field: 'asset_text.text_plain',
        }),
      ])
    )
    expect(byText.results[0].recommended_next_tool_calls[0]).toMatchObject({
      tool: 'document_text_read',
    })

    const byContactName = await runTool('document_find', {
      selectors: [{ selector_type: 'contact', name: 'Ada Lovelace' }],
      limit: 5,
    })
    expect(byContactName.results[0].asset.id).toBe(ids.assetId)
    expect(byContactName.results[0].match.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          evidence_type: 'contact_entity_link_match',
        }),
      ])
    )

    const byCompanyName = await runTool('document_find', {
      selectors: [{ selector_type: 'company', name: 'Source Detail Company' }],
      limit: 5,
    })
    expect(byCompanyName.results[0].asset.id).toBe(ids.assetId)
    expect(byCompanyName.results[0].connections.email_attachments[0]).toMatchObject({
      email_message_id: ids.emailMessageId,
      email_thread_id: ids.emailThreadId,
    })

    const byEmailMessage = await runTool('document_find', {
      selectors: [{ selector_type: 'email_message', message_id: ids.emailMessageId }],
      limit: 5,
    })
    expect(byEmailMessage.results[0].asset.id).toBe(ids.assetId)
    expect(byEmailMessage.results[0].match.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          evidence_type: 'email_attachment_match',
          email_attachment_id: ids.emailAttachmentId,
        }),
      ])
    )

    const bySource = await runTool('document_find', {
      selectors: [
        {
          selector_type: 'source',
          source_parent_type: 'email_message',
          source_parent_id: ids.emailMessageId,
        },
      ],
      limit: 5,
    })
    expect(bySource.results[0].asset.id).toBe(ids.assetId)
    expect(bySource.results[0].match.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          evidence_type: 'asset_source_match',
          source_parent_id: ids.emailMessageId,
        }),
      ])
    )
  })

  it('queues and deduplicates PDF text extraction requests without running OCR inline', async () => {
    const ids = await seedDetailObjects()

    const first = await runTool('document_text_extract', {
      asset_id: ids.assetId,
      mode: 'native_then_ocr',
      reason: 'Source detail test request.',
    })
    expect(first.jobs.map((job: any) => job.job_type).sort()).toEqual(['ocr', 'text_extract'])
    expect(first.jobs.every((job: any) => job.status === 'pending')).toBe(true)
    expect(first.jobs.every((job: any) => job.deduped === false)).toBe(true)

    const second = await runTool('document_text_extract', {
      asset_id: ids.assetId,
      mode: 'native_then_ocr',
      reason: 'Source detail duplicate request.',
    })
    expect(second.jobs.map((job: any) => job.job_type).sort()).toEqual(['ocr', 'text_extract'])
    expect(second.jobs.every((job: any) => job.deduped === true)).toBe(true)

    const rows = await db
      .selectFrom('asset_processing_jobs')
      .select(['job_type', 'status'])
      .where('tenant_id', '=', tenantId)
      .where('asset_id', '=', ids.assetId)
      .orderBy('job_type', 'asc')
      .execute()
    expect(rows.sort((left, right) => left.job_type.localeCompare(right.job_type))).toEqual([
      expect.objectContaining({ job_type: 'ocr', status: 'pending' }),
      expect.objectContaining({ job_type: 'text_extract', status: 'pending' }),
    ])
  })

  it('queues native extraction for supported chat text formats and does not queue OCR', async () => {
    const ids = await seedDetailObjects()
    await db
      .updateTable('assets')
      .set({
        original_filename: 'chat-upload.jsonl',
        mime: 'application/octet-stream',
        size_bytes: 64,
      })
      .where('id', '=', ids.assetId)
      .execute()
    await db
      .updateTable('asset_versions')
      .set({
        filename: 'chat-upload.jsonl',
        mime: 'application/octet-stream',
        size_bytes: 64,
      })
      .where('id', '=', ids.assetVersionId)
      .execute()

    const result = await runTool('document_text_extract', {
      asset_id: ids.assetId,
      mode: 'native_then_ocr',
      reason: 'Prepare selected chat upload.',
    })

    expect(result.request).toMatchObject({
      requested_mode: 'native_then_ocr',
      effective_mode: 'native_only',
    })
    expect(result.extraction_capability).toMatchObject({
      format: 'jsonl',
      source: 'txt',
      native_extraction: true,
      ocr_supported: false,
    })
    expect(result.coverage).toMatchObject({ coverage_status: 'in_progress' })
    expect(result.jobs).toHaveLength(1)
    expect(result.jobs[0]).toMatchObject({ job_type: 'text_extract', status: 'pending' })

    const rows = await db
      .selectFrom('asset_processing_jobs')
      .select(['job_type', 'payload'])
      .where('tenant_id', '=', tenantId)
      .where('asset_id', '=', ids.assetId)
      .execute()
    expect(rows).toEqual([
      expect.objectContaining({
        job_type: 'text_extract',
        payload: expect.objectContaining({
          source: 'txt',
          format: 'jsonl',
          coverage_contract: 'prepared_asset_text.v1',
        }),
      }),
    ])
  })

  it('returns a normalized unsupported state instead of queueing binary extraction', async () => {
    const ids = await seedDetailObjects()
    await db
      .updateTable('assets')
      .set({ original_filename: 'legacy.doc', mime: 'application/msword', size_bytes: 64 })
      .where('id', '=', ids.assetId)
      .execute()
    await db
      .updateTable('asset_versions')
      .set({ filename: 'legacy.doc', mime: 'application/msword', size_bytes: 64 })
      .where('id', '=', ids.assetVersionId)
      .execute()

    const result = await runTool('document_text_extract', {
      asset_id: ids.assetId,
    })

    expect(result).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      detected: {
        mime: 'application/msword',
        filename: 'legacy.doc',
      },
      runtime_retryable: false,
      planner_retryable: true,
    })
    const jobs = await db
      .selectFrom('asset_processing_jobs')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('asset_id', '=', ids.assetId)
      .execute()
    expect(jobs).toHaveLength(0)
  })

  // ProjectMem #1293: two users in one tenant; each agent run reads its own user's mailbox only.
  it('reads only the acting user own mailbox when two users share a tenant', async () => {
    const otherUserId = id()
    const otherAccountId = id()
    const mailboxlessUserId = id()
    await createIntegrationAccount(db, {
      tenantId,
      userId: otherUserId,
      accountId: otherAccountId,
      provider: 'google',
    })
    const marker = `MAILBOX_SCOPE_${tenantId.slice(0, 8)}`
    const insertMessage = (owner: string, account: string) => scopedFixtureWrite(db, tenantId, async trx => {
      const messageId = id()
      await trx
        .insertInto('email_message')
        .values({
          id: messageId,
          tenant_id: tenantId,
          user_id: owner,
          thread_id: null,
          source_provider: 'google',
          source_account_id: account,
          source_object_id: `message-${messageId}`,
          message_id_header: `<${messageId}@example.test>`,
          from_addr: jsonb({ email: 'sender@example.test', name: 'Sender' }),
          to_addrs: jsonb([{ email: 'user@example.test', name: 'User' }]),
          cc_addrs: jsonb([]),
          bcc_addrs: jsonb([]),
          reply_to_addrs: jsonb([]),
          subject: `${marker} private subject`,
          snippet: 'Private snippet',
          body_text: `Private body of ${owner}`,
          body_html: null,
          sent_at: new Date(),
          received_at: new Date(),
          direction: 'inbound',
          flags: jsonb({}),
          raw_headers: jsonb({}),
          raw: jsonb({}),
          updated_at: new Date(),
        } as any)
        .execute()
      return messageId
    })
    const ownMessageId = await insertMessage(userId, accountId)
    const otherMessageId = await insertMessage(otherUserId, otherAccountId)
    const runAs = async (actor: string, toolName: any, payload: unknown) =>
      JSON.parse(
        await executeCanonicalAgentTool(
          { tenantId, userId: actor, agentId, toolName, payload },
          db as any
        )
      )
    const search = { text: marker, direction: 'all', limit: 10 }

    const own = await runAs(userId, 'email_message_search_text', search)
    expect(own.map((row: { id: string }) => row.id)).toEqual([ownMessageId])
    const other = await runAs(otherUserId, 'email_message_search_text', search)
    expect(other.map((row: { id: string }) => row.id)).toEqual([otherMessageId])

    const foreignRead = await runAs(userId, 'email_message_lookup_one', {
      selector_type: 'message_id',
      message_id: otherMessageId,
    })
    expect(foreignRead.error_code).toBe('NOT_FOUND')
    expect(JSON.stringify(foreignRead)).not.toContain('Private body')
    const ownRead = await runAs(otherUserId, 'email_message_lookup_one', {
      selector_type: 'message_id',
      message_id: otherMessageId,
    })
    expect(ownRead.body_text).toBe(`Private body of ${otherUserId}`)

    const mailboxless = await runAs(mailboxlessUserId, 'email_message_search_text', search)
    expect(mailboxless).toMatchObject({
      status: 'insufficient',
      insufficient_reason: 'no_active_mailbox',
      items: [],
    })
  })

  it('enforces tenant scope for detail reads', async () => {
    const ids = await seedDetailObjects()
    const result = await runTool('task_lookup_one', { task_id: ids.taskId }, otherTenantId)

    expect(result.error_code).toBe('NOT_FOUND')
  })

  it('rewrites calendar prepared-object detail recommendations to scoped event refs', async () => {
    const eventId = id()
    const objectRefId = id()

    await scopedFixtureWrite(db, tenantId, async trx => {
      await trx
        .insertInto('calendar_event')
        .values({
          id: eventId,
          tenant_id: tenantId,
          user_id: userId,
          source_provider: 'google',
          source_account_id: accountId,
          source_object_id: `calendar-detail-${eventId}`,
          title: 'Calendar detail event',
          description: 'Calendar detail description',
          location: 'Calendar detail room',
          is_all_day: false,
          start_time: new Date(Date.now() + 86_400_000),
          end_time: new Date(Date.now() + 90_000_000),
          status: 'confirmed',
          visibility: 'default',
          conference: jsonb({}),
          raw: jsonb({}),
        } as any)
        .execute()

      await trx
        .insertInto('calendar_attendee')
        .values({
          id: id(),
          calendar_event_id: eventId,
          name: 'Calendar Detail',
          email: 'calendar-detail@example.test',
          role: 'required',
          response_status: 'accepted',
          is_organizer: false,
          is_self: false,
        } as any)
        .execute()
    })

    await db
      .insertInto('object_ref')
      .values({
        id: objectRefId,
        tenant_id: tenantId,
        workspace_id: null,
        object_type: 'calendar_event',
        object_id: eventId,
        source_kind: 'provider_synced',
        source_provider: 'google',
        source_external_id: `calendar-detail-${eventId}`,
        source_account_id: accountId,
        owner_user_id: userId,
        creator_user_id: null,
        active_hat_id: hatId,
        source_hash: `calendar-detail-${eventId}`,
        source_version: 1,
        visibility_scope: 'tenant',
        privacy_flags: jsonb({}),
        no_ai_usage: false,
        ai_enrichment_state: 'partial',
        enrichment_error: null,
      } as any)
      .execute()

    await db
      .insertInto('prepared_object_projection')
      .values({
        id: id(),
        tenant_id: tenantId,
        workspace_id: null,
        object_ref_id: objectRefId,
        projection_key: 'agent_context_v1',
        source_hash: `calendar-detail-${eventId}`,
        status: 'active',
        projection_payload: jsonb({
          recommended_next_tool_calls: [
            {
              tool: 'calendar_event_lookup_one',
              reason: 'Inspect calendar event source.',
              payload_preview: {
                selector_type: 'event_id',
                event_id: eventId,
              },
            },
          ],
          answerability: {
            safe_to_answer_from_metadata: false,
            detail_required: true,
            raw_source_required: true,
            blocking_unknowns: ['raw_source_required'],
            confidence_score: 0.4,
            metadata_status: 'incomplete',
          },
        }),
      } as any)
      .execute()

    const preparedInput = {
      tenantId,
      userId,
      agentId,
      toolName: 'known_item_lookup_one' as const,
      payload: {
        selector: { object_ref_id: objectRefId },
      },
    }
    const prepared = JSON.parse(await executeCanonicalAgentTool(preparedInput as any, db as any))
    const call = prepared.prepared_object.recommended_next_tool_calls[0]

    expect(call).toMatchObject({
      tool: 'calendar_event_lookup_one',
      payload_preview: {
        selector_type: 'event_ref',
        event_ref: 'event_1',
      },
    })

    const detail = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          userId,
          agentId,
          referenceStore: (preparedInput as any).referenceStore,
          toolName: 'calendar_event_lookup_one',
          payload: call.payload_preview,
        } as any,
        db as any
      )
    )

    expect(detail.ref).toBe('event_1')
    expect(detail.title).toBe('Calendar detail event')
  })
})
