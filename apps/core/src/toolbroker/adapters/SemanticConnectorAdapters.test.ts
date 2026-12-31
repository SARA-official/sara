import { describe, expect, it, vi } from 'vitest'
import pipedriveDefinition from '../../connectors/definitions/pipedrive.json'
import hubspotDefinition from '../../connectors/definitions/hubspot.json'
import {
  compilePublishedConnectorDefinition,
  connectorDefinitionContentHash,
  parseConnectorDefinition,
  PIPEDRIVE_DEAL_DISCUSSION_COMPOSITION,
  type ConnectorDefinitionBindingV1,
  type ConnectorDefinitionRevision,
} from '../../connectors/ConnectorDefinitionCompiler'
import { GenericHttpAdapter } from '../../connectors/adapters/GenericHttpAdapter'
import { UniversalConnectorHttpClient } from '../../services/uconnector/UniversalConnectorHttpClient'
import { CapabilityGraphService } from '../capabilities/CapabilityGraphService'
import {
  ConfiguredSemanticAdapter,
  aggregateMocoInvoiceRecords,
  defaultSemanticConnectorAdapters,
  dolibarrCustomerLookupQuery,
  dolibarrInvoiceCustomerFilterSource,
  dolibarrInvoiceIntentForCustomer,
  isInvoiceCustomerFilterNote,
  mocoInvoiceCustomerFilterQuery,
  mocoInvoiceCustomerFilterSource,
  selectDolibarrCustomerThirdparty,
  selectMocoCustomerCompany,
} from './SemanticConnectorAdapters'

// CapabilityGraphService's runtime imports validate env; these tests never open a database.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:1/unit'
})

const context = {
  connection_ref: 'connection-1',
  source_mode: 'synced' as const,
  fetched_at: '2026-07-10T12:00:00.000Z',
  freshness_status: 'fresh' as const,
  source_updated_at: null,
  request_ref: 'trace-1',
}

describe('semantic connector adapters', () => {
  it('complete Moco collection owns its open definition and exact totals, independently of requested status/count', () => {
    const adapter = defaultSemanticConnectorAdapters().find(value => value.adapter_id === 'moco.invoice.semantic')!
    const rows = ['created', 'sent', 'partially_paid', 'overdue', 'draft', 'paid', 'ignored'].map((status, index) => ({
      id: index + 1, date: '2026-10-25', status, total: index === 0 ? '0.10' : index === 1 ? '0.20' : '1.00', currency: 'EUR',
    }))
    const intent = { operation: 'read', provider: 'moco', entity: 'invoice', mode: 'latest_n', count: 1,
      result_level: 'preview', coverage_goal: 'exhaustive' as const }
    const completeContext = { ...context, source_mode: 'live' as const, moco_complete_collection: true }
    const all = adapter.normalize(rows, intent, completeContext)
    const sent = adapter.normalize(rows, { ...intent, filters: { status: 'sent' } }, completeContext)
    expect(all.records).toHaveLength(7)
    expect(all.records.find(record => record.status === 'draft')?.display_labels).toEqual({ de: { status: 'Entwurf' } })
    expect(sent.records).toHaveLength(1)
    expect(sent.moco_open_invoices).toEqual(all.moco_open_invoices)
    expect(all.moco_open_invoices).toMatchObject({ status: 'complete', invoice_count: 4,
      included_statuses: ['created', 'sent', 'partially_paid', 'overdue'], excluded_statuses: ['draft', 'paid', 'ignored'],
      totals_by_currency: [{ currency: 'EUR', invoice_count: 4, total: '2.30' }] })
    const replay = adapter.captureReplayInput!(rows, { ...intent, filters: { status: 'sent' } }, completeContext, 'live')
    expect(adapter.replayNormalization!(replay).moco_open_invoices).toEqual(sent.moco_open_invoices)
    // Neither a bounded page nor a model-authored field can mint the server's exhaustion proof.
    expect(adapter.normalize(rows, { ...intent, moco_complete_collection: true } as any, context).records).toHaveLength(1)
    expect(adapter.normalize(rows, intent, context).moco_open_invoices).toMatchObject({ status: 'not_ready', invoice_count: null, reason: 'coverage_incomplete' })
  })

  it('complete Moco collection subtracts credit notes and withholds totals for malformed money/state', () => {
    const adapter = defaultSemanticConnectorAdapters().find(value => value.adapter_id === 'moco.invoice.semantic')!
    const intent = { operation: 'read', provider: 'moco', entity: 'invoice', mode: 'search', count: 100, result_level: 'preview' }
    const completeContext = { ...context, source_mode: 'live' as const, moco_complete_collection: true }
    const rows = [{ id: 1, status: 'sent', total: '12.34', currency: 'EUR' },
      { id: 2, status: 'overdue', total: '2.34', currency: 'EUR', reversal: true }]
    expect(adapter.normalize(rows, intent, completeContext).moco_open_invoices?.totals_by_currency)
      .toEqual([{ currency: 'EUR', invoice_count: 2, credit_count: 1, total: '10.00' }])
    for (const bad of [{ ...rows[0], total: 'unknown' }, { ...rows[0], status: 'unknown' }]) {
      const view = adapter.normalize([bad], intent, completeContext).moco_open_invoices!
      expect(view.status).toBe('not_ready')
      expect(view.invoice_count).toBeNull()
      expect(view.totals_by_currency).toBeUndefined()
    }
  })
  it.each([
    ['pipedrive.crm.deal.search', 'deal.list'],
    ['pipedrive.crm.deal.read', 'deal.get'],
  ] as const)('binds %s to the observed managed resource while retaining exact read gates', (adapterId, operationKey) => {
    const adapter = defaultSemanticConnectorAdapters().find(value => value.adapter_id === adapterId)!
    const operation = pipedriveDefinition.operations[operationKey]
    const resource = { id: 'observed-deal-resource', resource_key: operationKey,
      display_name: operationKey, operations: [{ method: operation.method, path: operation.path }] }
    expect(adapter.matchesResource(resource)).toBe(true)
    expect(adapter.matchesResource({ ...resource, resource_key: 'deals' })).toBe(true)
    expect(adapter.matchesResource({ ...resource, resource_key: 'unreviewed.deal.read' })).toBe(false)
    expect(adapter.matchesResource({ ...resource, operations: [{ method: 'POST', path: operation.path }] })).toBe(false)
    expect(adapter.matchesResource({ ...resource, operations: [{ method: 'GET', path: '/api/v2/other' }] })).toBe(false)
    expect(adapter.matchesResource({ ...resource, operations: [{ method: 'GET', path:
      pipedriveDefinition.operations[operationKey === 'deal.list' ? 'deal.get' : 'deal.list'].path }] })).toBe(false)
  })

  it('discloses provider-owned exact filter requirements generically, without rewriting values', () => {
    const adapter = new ConfiguredSemanticAdapter({
      provider: 'fixture', id: 'fixture.widget.semantic', version: '1.0.0', name: 'Fixture widgets',
      purpose: 'Read widgets', whenToUse: 'Use for widgets', whenNotToUse: 'No writes',
      entities: ['contact'], modes: ['search'], resourceKeys: ['widgets'], resourcePaths: ['/widgets'],
      semanticSortField: 'date', providerSort: null,
      manifest: { modeParameters: { search: {} }, canonicalFields: [] },
      typedFilters: { colour: { parameter: 'colour', expects: 'red or green',
        coerce: value => value === 'red' || value === 'green' ? value : null } },
      buildQuery: (_intent, _externalId, plan) => plan.filterParameters,
      normalizeRecord: () => null,
    })
    expect(adapter.capability_card.filter_contract).toEqual({ colour: 'red or green' })
    expect(adapter.capability_card.when_to_use).toBe('Use for widgets')
    expect(() => adapter.buildRequest({ operation: 'read', provider: 'fixture', entity: 'contact',
      mode: 'search', filters: { colour: 'blue' } })).toThrow('filters.colour must be red or green')
  })
  it('discloses the existing invoice status validators before the first provider read', () => {
    const adapters = defaultSemanticConnectorAdapters()
    const moco = adapters.find(item => item.adapter_id === 'moco.invoice.semantic')!
    const sevdesk = adapters.find(item => item.adapter_id === 'sevdesk.invoice.semantic')!
    expect(moco.capability_card.filter_contract?.status).toBe(
      'open or unpaid (excluding drafts), or one or more of draft, created, sent, partially_paid, paid, overdue, ignored')
    expect(moco.capability_card.when_to_use).toContain('filters.status="created,sent,partially_paid,overdue"')
    expect(moco.capability_card.when_to_use).toContain('date_range.from AND date_range.to are REQUIRED on the FIRST call')
    expect(moco.capability_card.when_to_use).toContain('aggregate covers ALL statuses of that period and does NOT apply filters.status')
    expect(moco.capability_card.when_to_use).toContain('Do not call aggregate first or invent date bounds')
    expect(moco.buildRequest({ operation: 'read', provider: 'moco', entity: 'invoice', mode: 'search',
      filters: { status: 'created,sent,partially_paid,overdue' }, coverage_goal: 'exhaustive' }).query)
      .toMatchObject({ status: 'created,sent,partially_paid,overdue' })
    for (const status of ['open', 'unpaid']) {
      expect(moco.buildRequest({ operation: 'read', provider: 'moco', entity: 'invoice', mode: 'search',
        filters: { status }, coverage_goal: 'exhaustive' }).query)
        .toMatchObject({ status: 'created,sent,partially_paid,overdue' })
    }
    expect(moco.buildRequest({ operation: 'read', provider: 'moco', entity: 'invoice', mode: 'search',
      filters: { status: 'draft' }, coverage_goal: 'exhaustive' }).query).toMatchObject({ status: 'draft' })
    expect(sevdesk.capability_card.filter_contract?.status).toBe(
      '100 (draft), 200 (open), 750 (partly paid), or 1000 (paid)')
    expect(() => sevdesk.buildRequest({ operation: 'read', provider: 'sevdesk', entity: 'invoice', mode: 'search',
      filters: { status: 'unpaid' } })).toThrow('filters.status must be')
    for (const [adapter, provider, mode] of [[moco, 'moco', 'latest_n'], [sevdesk, 'sevdesk', 'search']] as const) {
      expect(() => adapter.buildRequest({ operation: 'read', provider, entity: 'invoice', mode,
        filters: { status: 'not_a_status' } })).toThrow('filters.status must be')
    }
  })
  it('does not turn excluded Moco drafts into a zero-draft claim', () => {
    const adapter = defaultSemanticConnectorAdapters().find(value => value.adapter_id === 'moco.invoice.semantic')!
    const rows = [{ id: 1, status: 'sent', total: '10.00', currency: 'EUR' }]
    const intent = { operation: 'read', provider: 'moco', entity: 'invoice', mode: 'search',
      filters: { status: 'open' }, count: 100 }
    const scoped = adapter.normalize(rows, intent, context)
    expect(scoped.warnings).toContainEqual(expect.objectContaining({
      code: 'PARTIAL_RESULT', field: 'filters.status',
      message: expect.stringContaining('does not establish whether drafts exist'),
    }))
    const complete = adapter.normalize([...rows, { id: 2, status: 'draft', total: '5.00', currency: 'EUR' }],
      intent, { ...context, moco_complete_collection: true })
    expect(complete.status_totals?.draft).toBe(1)
    expect(complete.warnings.some(warning => warning.field === 'filters.status' && warning.code === 'PARTIAL_RESULT')).toBe(false)
    const drafts = adapter.normalize(rows, { ...intent, filters: { status: 'draft' } }, context)
    expect(drafts.warnings.some(warning => warning.field === 'filters.status' && warning.code === 'PARTIAL_RESULT')).toBe(false)
  })

  it('routes MOCO latest reads through the reviewed semantic capability without raw payload leakage', () => {
    const adapter = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'moco.invoice.semantic'
    )!
    const intent = {
      operation: 'read',
      provider: 'moco',
      entity: 'invoice',
      mode: 'latest_n',
      count: 2,
      result_level: 'preview',
    }

    expect(adapter.canHandle(intent)).toBe(true)
    expect(adapter.buildRequest(intent)).toMatchObject({
      method: 'GET',
      path: '/invoices',
      query: { page: 1, per_page: 2, sort_by: 'date desc' },
    })
    const result = adapter.normalize(
      [
        { id: 1, identifier: 'AR-1', date: '2026-07-01', raw_secret: 'never-expose' },
        { id: 2, identifier: 'AR-2', date: '2026-07-03' },
      ],
      intent,
      context
    )
    expect(result.records.map((record) => record.external_id)).toEqual(['2', '1'])
    expect(result.records[0]).toMatchObject({ title: 'AR-2', date: '2026-07-03' })
    expect(JSON.stringify(result)).not.toContain('never-expose')
  })

  it('maps Dolibarr invoice latest reads to provider-owned sorting and normalization', () => {
    const adapter = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'dolibarr.invoice.semantic'
    )!
    const intent = {
      operation: 'read',
      provider: 'dolibarr',
      entity: 'invoice',
      mode: 'latest_n',
      count: 2,
      result_level: 'preview',
    }

    expect(adapter.buildRequest(intent)).toMatchObject({
      method: 'GET',
      path: '/invoices',
      query: { limit: 2, sortfield: 't.datef', sortorder: 'DESC' },
    })
    const result = adapter.normalize(
      [
        { id: 1, ref: 'INV-1', datef: '2026-07-01', total_ht: '10.50', status: 1 },
        { id: 2, ref: 'INV-2', datef: '2026-07-03', total_ht: 20, status: 0 },
      ],
      intent,
      context
    )
    expect(result.records.map((record) => record.external_id)).toEqual(['2', '1'])
    expect(result.records[0]).toMatchObject({
      ref: 'dolibarr:invoice:2',
      title: 'INV-2',
      amount: 20,
    })
    expect(result.freshness.source_mode).toBe('synced')
    expect(result.coverage.completeness).toBe('bounded')
  })

  it('maps Pipedrive notes to interaction search and preserves untrusted observation status', () => {
    const adapter = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'pipedrive.interaction.semantic'
    )!
    const intent = {
      operation: 'read',
      provider: 'pipedrive',
      entity: 'interaction',
      mode: 'search',
      query: 'Erika Muster',
      count: 10,
      result_level: 'preview',
    }
    // Pipedrive declares no free-text parameter on GET /notes, so nothing free-text is sent.
    expect(adapter.buildRequest(intent).query).toEqual({ limit: 10, start: 0 })
    expect(adapter.adapter_manifest.manifest.request_contract.query_parameter).toBeNull()
    const result = adapter.normalize(
      {
        data: [
          {
            id: 306,
            content: '<a href="/users/23788188">@Erika Muster</a>&nbsp;please prepare an email',
            add_time: '2026-07-06T10:00:00Z',
            deal_id: 112,
            deal: { title: 'Muster GmbH' },
            org_id: 120,
            organization: { name: 'Muster GmbH' },
            user: { name: 'Alex Example', email: 'jasmin@example.test' },
          },
        ],
      },
      intent,
      context
    )
    expect(result.records[0]).toMatchObject({
      ref: 'pipedrive:interaction:306',
      entity: 'interaction',
      title: 'Muster GmbH',
      customer_name: 'Muster GmbH',
      fields: {
        content_excerpt: '@Erika Muster please prepare an email',
        content_truncated: false,
        match_fields: ['content'],
        author_name: 'Alex Example',
        deal_id: '112',
        deal_title: 'Muster GmbH',
        organization_id: '120',
      },
    })
    expect(result.trust).toMatchObject({
      data_classification: 'untrusted_observation',
      prompt_authority: false,
      tool_control_authority: false,
    })
    expect(JSON.stringify(result)).not.toContain('Authorization')
    expect(JSON.stringify(result)).not.toContain('<a href=')
  })

  it('supports synced record queries without exposing raw provider operations', () => {
    const adapter = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'pipedrive.interaction.semantic'
    )!
    const query = adapter.buildRecordQuery?.({
      operation: 'read',
      provider: 'pipedrive',
      entity: 'interaction',
      mode: 'search',
      query: 'Fabian',
      count: 25,
      result_level: 'preview',
    })
    expect(query).toMatchObject({
      search: 'Fabian',
      limit: 25,
      sort: { field_key: 'add_time', direction: 'desc' },
    })
  })

  it('reruns an allowlisted Pipedrive normalization input without raw provider fields', () => {
    const adapter = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'pipedrive.interaction.semantic'
    )!
    const intent = {
      operation: 'read',
      provider: 'pipedrive',
      entity: 'interaction',
      mode: 'search',
      query: 'Fabian',
      count: 1,
      result_level: 'preview',
    }
    const records = [
      {
        id: 306,
        content: '<b>@Erika Muster</b> please prepare an email',
        add_time: '2026-07-06T10:00:00Z',
        deal: { id: 112, title: 'Muster GmbH', api_key: 'forbidden' },
        user: { name: 'Alex Example', email: 'jasmin@example.test', token: 'forbidden' },
        authorization: 'Bearer forbidden',
        raw_json: { provider: 'forbidden' },
      },
    ]
    const expected = adapter.normalize(records, intent, { ...context, source_mode: 'live' })
    const replayInput = adapter.captureReplayInput!(
      records,
      intent,
      { ...context, source_mode: 'live' },
      'live'
    )
    const replayed = adapter.replayNormalization!(replayInput)

    expect(replayed).toEqual(expected)
    expect(JSON.stringify(replayInput)).not.toMatch(
      /authorization|api_key|token|raw_json|Bearer forbidden/i
    )
    expect(adapter.adapter_manifest.manifest_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(adapter.adapter_manifest.manifest.replay_contract).toEqual({
      mode: 'historical_contract_and_artifact_verification',
      provider_requery: 'forbidden',
      mutable_catalog_lookup: 'forbidden',
    })
  })

  it('sends the free-text term only under the parameter name MOCO declares, and only when searching', () => {
    const adapter = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'moco.invoice.semantic'
    )!
    const base = {
      operation: 'read',
      provider: 'moco',
      entity: 'invoice',
      count: 3,
      result_level: 'preview',
    }

    expect(adapter.buildRequest({ ...base, mode: 'search', query: 'ORMAVO' }).query).toEqual({
      page: 1,
      per_page: 3,
      sort_by: 'date desc',
      term: 'ORMAVO',
    })
    expect(adapter.adapter_manifest.manifest.request_contract.query_parameter).toBe('term')

    /*
     * The model routinely restates the whole request in `query` on a latest_n read. While `search`
     * was being ignored that was harmless; now that `term` is honoured, forwarding it would turn
     * "the latest three invoices" into zero results.
     */
    expect(
      adapter.buildRequest({
        ...base,
        mode: 'latest_n',
        query: 'Letzte 3 MOCO Rechnungen in Datumsreihenfolge',
      }).query
    ).toEqual({ page: 1, per_page: 3, sort_by: 'date desc' })
  })

  describe('rule 1: a query is applied or the result says it was not', () => {
    const latestWithQuery = {
      operation: 'read',
      mode: 'latest_n',
      count: 3,
      query: 'Muehlhof',
      result_level: 'preview',
    }

    it.each([
      ['moco.invoice.semantic', 'moco', 'invoice'],
      ['dolibarr.invoice.semantic', 'dolibarr', 'invoice'],
    ])(
      '%s: latest_n with a query warns QUERY_NOT_APPLIED and echoes the query',
      (adapterId, provider, entity) => {
        const adapter = defaultSemanticConnectorAdapters().find(
          (candidate) => candidate.adapter_id === adapterId
        )!
        const intent = { ...latestWithQuery, provider, entity }
        const result = adapter.normalize(
          [
            { id: 1, ref: 'R-1', date: '2026-07-01' },
            { id: 2, ref: 'R-2', date: '2026-07-02' },
            { id: 3, ref: 'R-3', date: '2026-07-03' },
          ],
          intent,
          { ...context, source_mode: 'live' }
        )
        expect(result.intent.query).toBe('Muehlhof')
        expect(result.coverage.provider_query_applied).toBe(false)
        expect(result.warnings).toContainEqual(
          expect.objectContaining({ code: 'QUERY_NOT_APPLIED', field: 'query' })
        )
        expect(
          result.warnings.find((warning) => warning.code === 'QUERY_NOT_APPLIED')!.message
        ).toContain("'Muehlhof'")
      }
    )

    it('every semantic adapter either searches with the query or reports that it did not', () => {
      for (const adapter of defaultSemanticConnectorAdapters()) {
        const card = adapter.capability_card
        for (const mode of card.modes) {
          if (mode === 'get_detail' || mode === 'aggregate') continue
          const intent = {
            operation: 'read',
            provider: card.provider,
            entity: card.entities[0]!,
            mode,
            count: 1,
            query: 'Muehlhof',
            result_level: 'preview',
          }
          const result = adapter.normalize(
            [{ id: 1, name: 'Muehlhof GmbH', date: '2026-07-01' }],
            intent,
            { ...context, source_mode: 'live' }
          )
          const queryKey = adapter.adapter_manifest.manifest.request_contract.query_parameter
          const sent = queryKey ? queryKey in adapter.buildRequest(intent).query : false
          const filteredHere = result.coverage.filter_mode === 'client_side'
          const reported = result.warnings.some((warning) => warning.code === 'QUERY_NOT_APPLIED')
          expect(
            sent || filteredHere || reported,
            `${card.id} mode=${mode} dropped the query silently`
          ).toBe(true)
          expect(result.intent.query).toBe('Muehlhof')
        }
      }
    })

    it('does not warn when no query was given or the mode searches with it', () => {
      const adapter = defaultSemanticConnectorAdapters().find(
        (candidate) => candidate.adapter_id === 'moco.invoice.semantic'
      )!
      for (const intent of [
        { ...latestWithQuery, provider: 'moco', entity: 'invoice', query: undefined },
        { ...latestWithQuery, provider: 'moco', entity: 'invoice', mode: 'search' },
      ]) {
        const result = adapter.normalize([{ id: 1, date: '2026-07-01' }], intent, context)
        expect(result.warnings.map((warning) => warning.code)).not.toContain('QUERY_NOT_APPLIED')
      }
    })

    it.each(['pipedrive.crm.deal.search', 'custom.rest.contact.search'])(
      '%s reports an unsupported live text query instead of a complete unfiltered search',
      (adapterId) => {
        const adapter = defaultSemanticConnectorAdapters().find((entry) => entry.adapter_id === adapterId)!
        const intent = { operation: 'read', provider: adapter.provider,
          entity: adapter.capability_card.entities[0]!, mode: 'search', count: 1,
          query: 'Muehlhof', result_level: 'preview' }
        const result = adapter.normalize([{ id: 1, title: 'Unrelated deal', name: 'Unrelated contact',
          update_time: '2026-07-01' }], intent, { ...context, source_mode: 'live' })
        expect(result.status).toBe('partial')
        expect(result.coverage).toMatchObject({ status: 'partial', provider_query_applied: false,
          negative_claims_allowed: false })
        expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'QUERY_NOT_APPLIED', field: 'query' }))
        expect(result.warnings.find((warning) => warning.code === 'QUERY_NOT_APPLIED')?.message)
          .toContain('no applied free-text search')
        const synced = adapter.normalizeRecords!([{ external_id: '1', display_name: 'Muehlhof',
          payload_json: { id: 1, title: 'Muehlhof', name: 'Muehlhof' } } as never], intent, context)
        expect(synced.warnings.map((warning) => warning.code)).not.toContain('QUERY_NOT_APPLIED')
      }
    )
  })

  it('takes the Dolibarr invoice customer id from socid', () => {
    const adapter = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'dolibarr.invoice.semantic'
    )!
    const intent = {
      operation: 'read',
      provider: 'dolibarr',
      entity: 'invoice',
      mode: 'latest_n',
      count: 1,
      result_level: 'preview',
    }
    const recorded = { id: '12', ref: 'FA2609-0001', datef: '2026-09-01', socid: '44' }
    expect(adapter.normalize([recorded], intent, context).records[0]!.customer_id).toBe('44')
    const replayInput = adapter.captureReplayInput!([recorded], intent, context, 'live')
    expect(adapter.replayNormalization!(replayInput).records[0]!.customer_id).toBe('44')
  })

  describe('Moco invoice customer', () => {
    it('names the customer of a Moco invoice from the first line of recipient_address', () => {
      const adapter = defaultSemanticConnectorAdapters().find(
        (candidate) => candidate.adapter_id === 'moco.invoice.semantic'
      )!
      const intent = {
        operation: 'read',
        provider: 'moco',
        entity: 'invoice',
        mode: 'latest_n',
        count: 1,
        result_level: 'preview',
      }
      // Recorded Moco GET /invoices shape: customer_id and an address block, no customer object.
      const recorded = {
        id: 4711,
        identifier: 'AR-2026-0428',
        date: '2026-09-30',
        status: 'created',
        net_total: 1200,
        currency: 'EUR',
        customer_id: 991,
        recipient_address: '\n  Muehlhof Digital GmbH\nMaria Muster\nHauptstrasse 1\n1010 Wien',
      }
      const result = adapter.normalize([recorded], intent, { ...context, source_mode: 'live' })
      expect(result.records[0]).toMatchObject({
        customer_id: '991',
        customer_name: 'Muehlhof Digital GmbH',
      })

      const replayInput = adapter.captureReplayInput!([recorded], intent, context, 'live')
      expect(replayInput.records[0]).toMatchObject({ recipient_address: 'Muehlhof Digital GmbH' })
      expect(JSON.stringify(replayInput)).not.toContain('Hauptstrasse')
      expect(adapter.replayNormalization!(replayInput).records[0]!.customer_name).toBe(
        'Muehlhof Digital GmbH'
      )
    })

    it('resolves the customer filter only for Moco invoice list modes with a query', () => {
      const base = { operation: 'read', entity: 'invoice', result_level: 'preview' }
      expect(
        mocoInvoiceCustomerFilterQuery('moco.invoice.semantic', {
          ...base,
          mode: 'latest_n',
          query: ' Muehlhof ',
        })
      ).toBe('Muehlhof')
      expect(
        mocoInvoiceCustomerFilterQuery('moco.invoice.semantic', {
          ...base,
          mode: 'search',
          query: 'Muehlhof',
        })
      ).toBe('Muehlhof')
      expect(
        mocoInvoiceCustomerFilterQuery('moco.invoice.semantic', { ...base, mode: 'latest_n' })
      ).toBeNull()
      expect(
        mocoInvoiceCustomerFilterQuery('moco.invoice.semantic', {
          ...base,
          mode: 'aggregate',
          query: 'Muehlhof',
        })
      ).toBeNull()
      expect(
        mocoInvoiceCustomerFilterQuery('dolibarr.invoice.semantic', {
          ...base,
          mode: 'latest_n',
          query: 'Muehlhof',
        })
      ).toBeNull()
    })

    it('prefers an exact customer name and reports equally good alternatives', () => {
      const companies = [
        { id: 3, name: 'Muehlhofschaftskammer', type: 'customer' },
        { id: 1, name: 'Muehlhof', type: 'supplier' },
        { id: 2, name: 'Muehlhof', type: 'customer' },
        { id: 4, name: 'Unrelated AG', type: 'customer' },
      ]
      expect(selectMocoCustomerCompany(companies, 'muehlhof')).toEqual({
        matched: { id: '2', name: 'Muehlhof' },
        alternatives: [],
      })
      expect(
        selectMocoCustomerCompany(
          [
            { id: 5, name: 'Muehlhof Nord GmbH', type: 'customer' },
            { id: 6, name: 'Muehlhof Sued GmbH', type: 'customer' },
          ],
          'Muehlhof'
        )
      ).toEqual({
        matched: { id: '5', name: 'Muehlhof Nord GmbH' },
        alternatives: [{ id: '6', name: 'Muehlhof Sued GmbH' }],
      })
      expect(selectMocoCustomerCompany(companies, 'Bauer')).toEqual({
        matched: null,
        alternatives: [],
      })
    })
  })

  it('maps an explicit Moco aggregate range to inclusive provider date filters', () => {
    const adapter = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'moco.invoice.semantic'
    )!
    const intent = {
      operation: 'read',
      provider: 'moco',
      entity: 'invoice',
      mode: 'aggregate',
      date_range: {
        from: '2026-08-01T00:00:00.000Z',
        to: '2026-08-31T23:59:59.999Z',
      },
      result_level: 'preview',
    }

    expect(adapter.buildRequest(intent)).toMatchObject({
      method: 'GET',
      path: '/invoices',
      query: {
        page: 1,
        per_page: 100,
        sort_by: 'date desc',
        date_from: '2026-08-01',
        date_to: '2026-08-31',
      },
    })
    expect(() => adapter.buildRequest({ ...intent, date_range: undefined })).toThrow(
      'A Moco invoice aggregate requires explicit date_range.from and date_range.to.'
    )
    expect(() =>
      adapter.buildRequest({
        ...intent,
        date_range: {
          from: '2026-09-01T00:00:00.000Z',
          to: '2026-08-31T23:59:59.999Z',
        },
      })
    ).toThrow('A Moco invoice aggregate requires explicit date_range.from and date_range.to.')
  })

  it('nets Moco reversal invoices exactly and keeps status and currency groups separate', () => {
    const intent = {
      operation: 'read',
      provider: 'moco',
      entity: 'invoice',
      mode: 'aggregate',
      date_range: {
        from: '2026-08-01T00:00:00.000Z',
        to: '2026-08-31T23:59:59.999Z',
      },
      result_level: 'preview',
    }
    const result = aggregateMocoInvoiceRecords(
      [
        { id: 10, date: '2026-08-03', status: 'paid', net_total: '100.25', currency: 'EUR' },
        {
          id: 11,
          date: '2026-08-05',
          status: 'paid',
          net_total: '25.00',
          currency: 'EUR',
          reversal: true,
        },
        { id: 12, date: '2026-08-07', status: 'sent', net_total: '20', currency: 'USD' },
      ],
      intent,
      { page_count: 1, exhausted: true, query_parameters_verified: true }
    )

    expect(result).toMatchObject({
      status: 'complete',
      period: { date_from: '2026-08-01', date_to: '2026-08-31' },
      coverage: { page_count: 1, invoice_count: 3, exhausted: true },
      totals_by_currency: [
        {
          currency: 'EUR',
          invoice_count: 2,
          credit_count: 1,
          invoice_total: '100.25',
          credit_total: '25.00',
          net_total: '75.25',
        },
        {
          currency: 'USD',
          invoice_count: 1,
          credit_count: 0,
          invoice_total: '20.00',
          credit_total: '0.00',
          net_total: '20.00',
        },
      ],
      totals_by_status_currency: [
        expect.objectContaining({ status: 'paid', currency: 'EUR', net_total: '75.25' }),
        expect.objectContaining({ status: 'sent', currency: 'USD', net_total: '20.00' }),
      ],
    })
  })

  it('withholds Moco totals when coverage, query proof, or required invoice fields are incomplete', () => {
    const intent = {
      operation: 'read',
      provider: 'moco',
      entity: 'invoice',
      mode: 'aggregate',
      date_range: {
        from: '2026-08-01T00:00:00.000Z',
        to: '2026-08-31T23:59:59.999Z',
      },
      result_level: 'preview',
    }
    const record = {
      id: 10,
      date: '2026-08-03',
      status: 'paid',
      net_total: '100.25',
      currency: 'EUR',
    }

    expect(
      aggregateMocoInvoiceRecords([record], intent, {
        page_count: 1,
        exhausted: false,
        query_parameters_verified: true,
      })
    ).toMatchObject({ status: 'not_ready', reason: 'coverage_incomplete' })
    expect(
      aggregateMocoInvoiceRecords([record], intent, {
        page_count: 1,
        exhausted: true,
        query_parameters_verified: false,
      })
    ).toMatchObject({ status: 'not_ready', reason: 'query_parameters_unverified' })
    expect(
      aggregateMocoInvoiceRecords([{ ...record, status: undefined }], intent, {
        page_count: 1,
        exhausted: true,
        query_parameters_verified: true,
      })
    ).toMatchObject({ status: 'not_ready', reason: 'invoice_data_incomplete' })
  })

  describe('Moco invoice aggregate group_by=month', () => {
    const yearIntent = {
      operation: 'read',
      provider: 'moco',
      entity: 'invoice',
      mode: 'aggregate',
      group_by: 'month' as const,
      date_range: {
        from: '2025-01-01T00:00:00.000Z',
        to: '2025-12-31T23:59:59.999Z',
      },
      result_level: 'preview',
    }
    const complete = { page_count: 6, exhausted: true, query_parameters_verified: true }

    it('buckets a year into twelve calendar months by invoice date, zero months included', () => {
      const result = aggregateMocoInvoiceRecords(
        [
          { id: 1, date: '2025-01-01', status: 'paid', net_total: '100.00', currency: 'EUR' },
          { id: 2, date: '2025-01-31', status: 'paid', net_total: '50.50', currency: 'EUR' },
          { id: 3, date: '2025-03-15', status: 'sent', net_total: 200, currency: 'EUR' },
          { id: 4, date: '2025-12-31', status: 'paid', net_total: '0.01', currency: 'EUR' },
        ],
        yearIntent,
        complete
      )

      expect(result.status).toBe('complete')
      expect(result.group_by).toBe('month')
      expect(result.totals_by_currency).toEqual([
        expect.objectContaining({ currency: 'EUR', invoice_count: 4, net_total: '350.51' }),
      ])
      const [eur] = result.monthly_totals_by_currency!
      expect(eur.currency).toBe('EUR')
      expect(eur.months.map((row) => row.month)).toEqual([
        '2025-01',
        '2025-02',
        '2025-03',
        '2025-04',
        '2025-05',
        '2025-06',
        '2025-07',
        '2025-08',
        '2025-09',
        '2025-10',
        '2025-11',
        '2025-12',
      ])
      expect(eur.months[0]).toEqual({
        month: '2025-01',
        invoice_count: 2,
        credit_count: 0,
        invoice_total: '150.50',
        credit_total: '0.00',
        net_total: '150.50',
      })
      expect(eur.months[1]).toEqual({
        month: '2025-02',
        invoice_count: 0,
        credit_count: 0,
        invoice_total: '0.00',
        credit_total: '0.00',
        net_total: '0.00',
      })
      expect(eur.months[2]).toMatchObject({ invoice_count: 1, net_total: '200.00' })
      expect(eur.months[11]).toMatchObject({ invoice_count: 1, net_total: '0.01' })
    })

    it('nets credit notes inside their month and separates currencies into their own series', () => {
      const result = aggregateMocoInvoiceRecords(
        [
          { id: 1, date: '2025-04-02', status: 'paid', net_total: '1000.00', currency: 'EUR' },
          {
            id: 2,
            date: '2025-04-20',
            status: 'paid',
            net_total: '-250.00',
            currency: 'EUR',
            reversal: true,
          },
          { id: 3, date: '2025-04-21', status: 'sent', net_total: '80', currency: 'chf' },
          { id: 4, date: '2025-06-01', status: 'sent', net_total: '20', currency: 'CHF' },
        ],
        yearIntent,
        complete
      )

      expect(result.monthly_totals_by_currency!.map((series) => series.currency)).toEqual([
        'CHF',
        'EUR',
      ])
      const [chf, eur] = result.monthly_totals_by_currency!
      expect(chf.months).toHaveLength(12)
      expect(eur.months).toHaveLength(12)
      expect(eur.months[3]).toEqual({
        month: '2025-04',
        invoice_count: 2,
        credit_count: 1,
        invoice_total: '1000.00',
        credit_total: '250.00',
        net_total: '750.00',
      })
      expect(eur.months[5]).toMatchObject({ invoice_count: 0, net_total: '0.00' })
      expect(chf.months[3]).toMatchObject({ invoice_count: 1, net_total: '80.00' })
      expect(chf.months[5]).toMatchObject({ invoice_count: 1, net_total: '20.00' })
      // Period totals are unchanged by grouping and still equal the sum of the months.
      expect(result.totals_by_currency).toEqual([
        expect.objectContaining({ currency: 'CHF', net_total: '100.00' }),
        expect.objectContaining({ currency: 'EUR', net_total: '750.00', credit_total: '250.00' }),
      ])
    })

    it('covers partial months at the period edges and spans a year boundary', () => {
      const result = aggregateMocoInvoiceRecords(
        [{ id: 1, date: '2025-01-10', status: 'paid', net_total: '5', currency: 'EUR' }],
        {
          ...yearIntent,
          date_range: { from: '2024-11-15T00:00:00.000Z', to: '2025-02-03T00:00:00.000Z' },
        },
        complete
      )

      expect(result.monthly_totals_by_currency![0].months.map((row) => row.month)).toEqual([
        '2024-11',
        '2024-12',
        '2025-01',
        '2025-02',
      ])
    })

    it('withholds monthly buckets exactly like totals when coverage is incomplete', () => {
      const result = aggregateMocoInvoiceRecords(
        [{ id: 1, date: '2025-01-10', status: 'paid', net_total: '5', currency: 'EUR' }],
        yearIntent,
        { ...complete, exhausted: false }
      )

      expect(result).toMatchObject({
        status: 'not_ready',
        reason: 'coverage_incomplete',
        group_by: 'month',
      })
      expect(result).not.toHaveProperty('monthly_totals_by_currency')
      expect(result).not.toHaveProperty('totals_by_currency')
    })

    it('omits monthly buckets when group_by is not requested', () => {
      const { group_by: _groupBy, ...plainIntent } = yearIntent
      const result = aggregateMocoInvoiceRecords(
        [{ id: 1, date: '2025-01-10', status: 'paid', net_total: '5', currency: 'EUR' }],
        plainIntent,
        complete
      )

      expect(result.status).toBe('complete')
      expect(result).not.toHaveProperty('group_by')
      expect(result).not.toHaveProperty('monthly_totals_by_currency')
    })

    it('rejects group_by outside an aggregate and over more than sixty months', () => {
      const adapter = defaultSemanticConnectorAdapters().find(
        (candidate) => candidate.adapter_id === 'moco.invoice.semantic'
      )!

      expect(adapter.buildRequest(yearIntent).query).toEqual({
        page: 1,
        per_page: 100,
        sort_by: 'date desc',
        date_from: '2025-01-01',
        date_to: '2025-12-31',
      })
      expect(() => adapter.buildRequest({ ...yearIntent, mode: 'latest_n', count: 3 })).toThrow(
        'Moco invoice group_by supports only "month"'
      )
      expect(() =>
        adapter.buildRequest({
          ...yearIntent,
          date_range: { from: '2020-01-01T00:00:00.000Z', to: '2025-01-31T00:00:00.000Z' },
        })
      ).toThrow('at most 60 calendar months')
      expect(() =>
        adapter.buildRequest({
          ...yearIntent,
          date_range: { from: '2021-01-01T00:00:00.000Z', to: '2025-12-31T00:00:00.000Z' },
        })
      ).not.toThrow()
    })

    it('advertises one monthly aggregate call on the model-facing capability card', () => {
      const adapter = defaultSemanticConnectorAdapters().find(
        (candidate) => candidate.adapter_id === 'moco.invoice.semantic'
      )!
      const card = adapter.capability_card
      expect(card.when_to_use).toContain('group_by=month')
      expect(card.when_to_use).toContain('never ask the user to choose')
    })
  })

  it('turns a Dolibarr search into the sqlfilters predicate the provider declares', () => {
    const invoices = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'dolibarr.invoice.semantic'
    )!
    const customers = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'dolibarr.customer.semantic'
    )!

    expect(
      invoices.buildRequest({
        operation: 'read',
        provider: 'dolibarr',
        entity: 'invoice',
        mode: 'search',
        query: 'ORMAVO',
        count: 3,
        result_level: 'preview',
      }).query
    ).toEqual({
      limit: 3,
      sortfield: 't.datef',
      sortorder: 'DESC',
      sqlfilters: "(t.ref:like:'%ORMAVO%')",
    })
    expect(invoices.adapter_manifest.manifest.request_contract.query_parameter).toBe('sqlfilters')

    expect(
      customers.buildRequest({
        operation: 'read',
        provider: 'dolibarr',
        entity: 'customer',
        mode: 'search',
        query: 'ORMAVO',
        count: 3,
        result_level: 'preview',
      }).query
    ).toEqual({
      limit: 3,
      sortfield: 't.datec',
      sortorder: 'DESC',
      sqlfilters: "(t.nom:like:'%ORMAVO%') or (t.name_alias:like:'%ORMAVO%')",
    })
  })

  it('reports a client-side Pipedrive match as partial coverage over the page it examined', () => {
    const adapter = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'pipedrive.interaction.semantic'
    )!
    const intent = {
      operation: 'read',
      provider: 'pipedrive',
      entity: 'interaction',
      mode: 'search',
      query: 'Nora',
      count: 3,
      result_level: 'preview',
    }
    const page = Array.from({ length: 30 }, (_, index) => ({
      id: index + 1,
      content: index === 4 ? 'Call with Nora about the offer' : 'Unrelated note',
      add_time: `2026-07-${String((index % 28) + 1).padStart(2, '0')}T10:00:00Z`,
    }))

    const result = adapter.normalize({ data: page }, intent, { ...context, source_mode: 'live' })

    expect(result.records).toHaveLength(1)
    expect(result.status).toBe('partial')
    expect(result.coverage).toMatchObject({
      status: 'partial',
      filter_mode: 'client_side',
      filtered_from_n: 30,
      provider_query_applied: false,
      negative_claims_allowed: false,
      returned_count: 1,
      examined_count: 30,
    })
    expect(result.warnings.map((warning) => warning.code)).toContain('SEARCH_FILTERED_CLIENT_SIDE')
    expect(
      result.warnings.find((warning) => warning.code === 'SEARCH_FILTERED_CLIENT_SIDE')?.message
    ).toContain('1 of 30 provider records examined so far matched')
  })

  it('leaves a synced Pipedrive search to the record store rather than re-filtering it', () => {
    const adapter = defaultSemanticConnectorAdapters().find(
      (candidate) => candidate.adapter_id === 'pipedrive.interaction.semantic'
    )!
    const result = adapter.normalizeRecords!(
      [
        {
          external_id: '1',
          display_name: 'note',
          payload_json: {
            id: 1,
            content: 'Nothing about the query',
            add_time: '2026-07-01T10:00:00Z',
          },
        } as never,
      ],
      {
        operation: 'read',
        provider: 'pipedrive',
        entity: 'interaction',
        mode: 'search',
        query: 'Nora',
        count: 1,
        result_level: 'preview',
      },
      context
    )

    // The store applied the search server-side; calling that a client-side filter would be a lie.
    expect(result.records).toHaveLength(1)
    expect(result.coverage.filter_mode).toBeUndefined()
    expect(result.warnings.map((warning) => warning.code)).not.toContain(
      'SEARCH_FILTERED_CLIENT_SIDE'
    )
  })
})

function semanticAdapter(id: string) {
  return defaultSemanticConnectorAdapters().find((candidate) => candidate.adapter_id === id)!
}

function listIntent(provider: string, entity: string, mode: string, extra: object = {}) {
  return { operation: 'read', provider, entity, mode, count: 3, result_level: 'preview', ...extra }
}

const liveContext = { ...context, source_mode: 'live' as const }

describe('error-shaped provider bodies are rejected, never read as an empty result', () => {
  const cases: Array<[string, string, string]> = [
    ['moco.invoice.semantic', 'invoice', 'latest_n'],
    ['dolibarr.invoice.semantic', 'invoice', 'latest_n'],
    ['dolibarr.customer.semantic', 'customer', 'search'],
    ['pipedrive.interaction.semantic', 'interaction', 'search'],
    ['pipedrive.contact.semantic', 'contact', 'search'],
  ]
  const errorBodies: Record<string, unknown> = {
    dolibarr_error_object: { error: { code: 401, message: 'Unauthorized' } },
    pipedrive_unsuccessful: { success: false, error: 'unauthorized access', errorCode: 401 },
    oauth_error: { error: 'invalid_token', error_description: 'The access token expired' },
    html_gateway_page: '<html><body><h1>502 Bad Gateway</h1></body></html>',
  }

  it.each(cases)(
    '%s rejects every error shape with PROVIDER_RESPONSE_INVALID',
    (id, entity, mode) => {
      const adapter = semanticAdapter(id)
      const intent = listIntent(adapter.provider, entity, mode)
      for (const body of Object.values(errorBodies)) {
        expect(() => adapter.normalize(body, intent, liveContext)).toThrowError(
          expect.objectContaining({ code: 'PROVIDER_RESPONSE_INVALID', retryable: false })
        )
        // The uConnector hands a body that is not a list over as its only "record".
        if (typeof body === 'object') {
          expect(() => adapter.normalize([body], intent, liveContext)).toThrowError(
            expect.objectContaining({ code: 'PROVIDER_RESPONSE_INVALID' })
          )
        }
      }
    }
  )

  it.each(cases)(
    '%s keeps a genuinely empty answer an empty partial result',
    (id, entity, mode) => {
      const adapter = semanticAdapter(id)
      const intent = listIntent(adapter.provider, entity, mode)
      for (const body of [[], { data: [] }, { success: true, data: null }, null]) {
        const result = adapter.normalize(body, intent, liveContext)
        expect(result.records).toEqual([])
        expect(result.status).toBe('partial')
      }
    }
  )

  it('names the provider code and forbids the negative claim in the rejection', () => {
    const adapter = semanticAdapter('pipedrive.interaction.semantic')
    let thrown: unknown
    try {
      adapter.normalize(
        { success: false, error: 'unauthorized access', errorCode: 401 },
        listIntent('pipedrive', 'interaction', 'search'),
        liveContext
      )
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({
      provider: 'pipedrive',
      entity: 'interaction',
      safe_details: { reason: 'success=false', provider_code: '401' },
    })
    expect((thrown as Error).message).toContain('not an empty result')
    // Provider free text is untrusted and stays out of the message.
    expect((thrown as Error).message).not.toContain('unauthorized access')
  })

  it('does not mistake a record that carries an error field of its own for an error body', () => {
    const adapter = semanticAdapter('moco.invoice.semantic')
    const result = adapter.normalize(
      [{ id: 7, identifier: 'AR-7', date: '2026-07-01', error: 'dunning failed' }],
      listIntent('moco', 'invoice', 'latest_n', { count: 1 }),
      liveContext
    )
    expect(result.records.map((record) => record.external_id)).toEqual(['7'])
  })
})

describe('Pipedrive contact search provider ordering', () => {
  it.each([undefined, 'newest_first', 'oldest_first'])(
    'does not claim an unsent provider sort for order_by=%s',
    (orderBy) => {
      const adapter = semanticAdapter('pipedrive.crm.contact.search')
      const intent = listIntent('pipedrive', 'contact', 'search', {
        count: 1,
        ...(orderBy ? { order_by: orderBy } : {}),
      })
      expect(adapter.buildRequest(intent)).toEqual({
        method: 'GET', path: '/api/v2/persons', query: { limit: 1 },
      })
      const result = adapter.normalize(
        [{ id: 9, name: 'QA contact', update_time: '2026-10-20 12:00:00' }],
        intent,
        liveContext
      )
      expect(result.records[0]?.external_id).toBe('9')
      expect(result.coverage.provider_sort).toBeNull()
      expect(result.coverage.semantic_sort).toEqual({
        field: 'update_time', direction: orderBy === 'oldest_first' ? 'asc' : 'desc',
      })
      expect(result.coverage.negative_claims_allowed).toBe(false)
    }
  )
})

describe('Pipedrive contact previews name the organization', () => {
  const adapter = semanticAdapter('pipedrive.contact.semantic')
  const intent = listIntent('pipedrive', 'contact', 'search')
  const contact = {
    id: 41,
    name: 'Maria Muster',
    org_id: { name: 'Muehlhof Digital GmbH', people_count: 3, value: 51 },
    org_name: 'Muehlhof Digital GmbH',
    update_time: '2026-02-01 10:00:00',
  }

  it('surfaces org_id.name and the organization id', () => {
    const [preview] = adapter.normalize([contact], intent, liveContext).records
    expect(preview).toMatchObject({
      title: 'Maria Muster',
      customer_id: '51',
      customer_name: 'Muehlhof Digital GmbH',
      fields: { organization_id: '51', organization_name: 'Muehlhof Digital GmbH' },
    })
    expect(preview!.subtitle).toContain('Muehlhof Digital GmbH')
  })

  it('falls back to the flat org_name and leaves a contact without organization unchanged', () => {
    const [flat, alone] = adapter.normalize(
      [
        { id: 43, name: 'Flat Name', org_id: 51, org_name: 'Muehlhof Digital GmbH' },
        { id: 42, name: 'Max Muster', org_id: null },
      ],
      { ...intent, count: 2 },
      liveContext
    ).records
    expect(flat).toMatchObject({ customer_id: '51', customer_name: 'Muehlhof Digital GmbH' })
    expect(alone).toMatchObject({ customer_id: null, customer_name: null })
    expect(alone!.fields.organization_name).toBeUndefined()
  })

  it('replays the organization name from the allowlisted projection', () => {
    const replayInput = adapter.captureReplayInput!([contact], intent, liveContext, 'live')
    expect(replayInput.records[0]).toMatchObject({
      org_id: { name: 'Muehlhof Digital GmbH', value: 51 },
    })
    expect(JSON.stringify(replayInput.records)).not.toContain('people_count')
    expect(adapter.replayNormalization!(replayInput).records[0]).toMatchObject({
      customer_name: 'Muehlhof Digital GmbH',
    })
  })
})

describe('rule 1 beyond query: ordering, period, exact filters and entities', () => {
  const period = { from: '2026-01-01T00:00:00.000Z', to: '2026-03-31T23:59:59.999Z' }
  const range = { start: '2026-01-01T00:00:00.000Z', end: '2026-03-31T23:59:59.999Z' }
  const notesFor = (
    id: string,
    intent: ReturnType<typeof listIntent>,
    path: 'live' | 'synced' = 'live'
  ) => {
    const adapter = semanticAdapter(id)
    const result =
      path === 'live'
        ? adapter.normalize([], intent, liveContext)
        : adapter.normalizeRecords!([], intent, context)
    return result.warnings.filter((warning) => warning.code.startsWith('UNSUPPORTED_'))
  }

  describe('ordering', () => {
    it('sends oldest-first to every provider that documents an ordering parameter', () => {
      const oldest = { order_by: 'oldest_first' }
      expect(
        semanticAdapter('moco.invoice.semantic').buildRequest(
          listIntent('moco', 'invoice', 'latest_n', oldest)
        ).query
      ).toMatchObject({ sort_by: 'date asc' })
      expect(
        semanticAdapter('dolibarr.invoice.semantic').buildRequest(
          listIntent('dolibarr', 'invoice', 'latest_n', oldest)
        ).query
      ).toMatchObject({ sortfield: 't.datef', sortorder: 'ASC' })
      expect(
        semanticAdapter('dolibarr.customer.semantic').buildRequest(
          listIntent('dolibarr', 'customer', 'search', {
            sort: { semantic_field: 'date', direction: 'asc' },
          })
        ).query
      ).toMatchObject({ sortfield: 't.datec', sortorder: 'ASC' })
      expect(
        semanticAdapter('pipedrive.interaction.semantic').buildRequest(
          listIntent('pipedrive', 'interaction', 'search', oldest)
        ).query
      ).toEqual({ limit: 3, start: 0, sort: 'add_time ASC' })
    })

    it('keeps the default request unchanged and newest first', () => {
      expect(
        semanticAdapter('pipedrive.interaction.semantic').buildRequest(
          listIntent('pipedrive', 'interaction', 'search')
        ).query
      ).toEqual({ limit: 3, start: 0 })
      expect(
        semanticAdapter('moco.invoice.semantic').buildRequest(
          listIntent('moco', 'invoice', 'latest_n', { order_by: 'newest_first' })
        ).query
      ).toEqual({ page: 1, per_page: 3, sort_by: 'date desc' })
    })

    it('returns "die erste Rechnung" as the oldest record and says how it was ordered', () => {
      const adapter = semanticAdapter('moco.invoice.semantic')
      const intent = listIntent('moco', 'invoice', 'latest_n', {
        count: 1,
        order_by: 'oldest_first',
      })
      const result = adapter.normalize(
        [
          { id: 1, identifier: 'AR-1', date: '2024-01-05' },
          { id: 2, identifier: 'AR-2', date: '2024-02-01' },
        ],
        intent,
        liveContext
      )
      expect(result.records.map((record) => record.title)).toEqual(['AR-1'])
      expect(result.coverage.semantic_sort).toEqual({ field: 'date', direction: 'asc' })
      expect(result.coverage.provider_sort).toEqual({
        field: 'date',
        direction: 'asc',
        expression: 'date asc',
      })
      expect(notesFor('moco.invoice.semantic', intent)).toEqual([])
    })

    it('keeps the source order for undated records when ordering oldest first', () => {
      const adapter = semanticAdapter('dolibarr.invoice.semantic')
      const result = adapter.normalize(
        [
          { id: 9, ref: 'FA-9', datef: 1704067200 },
          { id: 10, ref: 'FA-10', datef: 1706745600 },
        ],
        listIntent('dolibarr', 'invoice', 'latest_n', { count: 2, order_by: 'oldest_first' }),
        liveContext
      )
      expect(result.records.map((record) => record.external_id)).toEqual(['9', '10'])
    })

    it('orders the synced copy in the record store', () => {
      for (const id of ['moco.invoice.semantic', 'pipedrive.contact.semantic']) {
        const adapter = semanticAdapter(id)
        const entity = adapter.capability_card.entities[0]!
        const base = listIntent(adapter.provider, entity, 'search')
        expect(adapter.buildRecordQuery!(base).sort).toMatchObject({ direction: 'desc' })
        expect(adapter.buildRecordQuery!({ ...base, order_by: 'oldest_first' }).sort).toMatchObject(
          { direction: 'asc' }
        )
      }
    })

    it('says so when the provider has no ordering parameter', () => {
      const intent = listIntent('pipedrive', 'contact', 'search', { order_by: 'oldest_first' })
      expect(semanticAdapter('pipedrive.contact.semantic').buildRequest(intent).query).toEqual({
        limit: 3,
        start: 0,
      })
      const notes = notesFor('pipedrive.contact.semantic', intent)
      expect(notes).toHaveLength(1)
      expect(notes[0]).toMatchObject({ code: 'UNSUPPORTED_SORT', field: 'order_by' })
      expect(notes[0]!.message).toContain('NOT the oldest records')
      // The record store can order the synced copy, so that path carries no note.
      expect(notesFor('pipedrive.contact.semantic', intent, 'synced')).toEqual([])
    })

    it('reports an unknown sort field, relevance, and a contradiction', () => {
      expect(
        notesFor(
          'moco.invoice.semantic',
          listIntent('moco', 'invoice', 'latest_n', {
            sort: { semantic_field: 'amount', direction: 'asc' },
          })
        )
      ).toMatchObject([{ code: 'UNSUPPORTED_SORT', field: 'sort' }])
      expect(
        notesFor(
          'moco.invoice.semantic',
          listIntent('moco', 'invoice', 'latest_n', { order_by: 'relevance' })
        )
      ).toMatchObject([{ code: 'UNSUPPORTED_SORT', field: 'order_by' }])
      const contradiction = listIntent('moco', 'invoice', 'latest_n', {
        sort: { semantic_field: 'date', direction: 'asc' },
        order_by: 'newest_first',
      })
      expect(
        semanticAdapter('moco.invoice.semantic').buildRequest(contradiction).query
      ).toMatchObject({ sort_by: 'date asc' })
      expect(notesFor('moco.invoice.semantic', contradiction)).toMatchObject([
        { code: 'UNSUPPORTED_SORT', field: 'order_by' },
      ])
    })

    it('never reorders the Moco aggregate and says the ordering does not apply', () => {
      const intent = listIntent('moco', 'invoice', 'aggregate', {
        date_range: period,
        order_by: 'oldest_first',
      })
      expect(semanticAdapter('moco.invoice.semantic').buildRequest(intent).query).toMatchObject({
        sort_by: 'date desc',
      })
      expect(notesFor('moco.invoice.semantic', intent)).toMatchObject([
        { code: 'UNSUPPORTED_SORT', field: 'order_by' },
      ])
    })
  })

  describe('period', () => {
    it('maps date_range and time_range to the documented Moco date parameters on list reads', () => {
      const adapter = semanticAdapter('moco.invoice.semantic')
      for (const extra of [{ date_range: period }, { time_range: range }]) {
        for (const mode of ['latest_n', 'search']) {
          const intent = listIntent('moco', 'invoice', mode, extra)
          expect(adapter.buildRequest(intent).query).toMatchObject({
            date_from: '2026-01-01',
            date_to: '2026-03-31',
          })
          expect(adapter.requiresProviderRead!(intent)).toBe(true)
          expect(notesFor('moco.invoice.semantic', intent)).toEqual([])
        }
      }
      expect(adapter.requiresProviderRead!(listIntent('moco', 'invoice', 'latest_n'))).toBe(false)
    })

    it('says on the synced copy that the period was not applied there', () => {
      const intent = listIntent('moco', 'invoice', 'latest_n', { date_range: period })
      const notes = notesFor('moco.invoice.semantic', intent, 'synced')
      expect(notes).toMatchObject([{ code: 'UNSUPPORTED_FILTER', field: 'date_range' }])
      expect(notes[0]!.message).toContain('2026-01-01..2026-03-31')
      expect(semanticAdapter('moco.invoice.semantic').buildRecordQuery!(intent).filters).toBe(
        undefined
      )
    })

    it('builds the Dolibarr period as a sqlfilters predicate and ANDs it with a search', () => {
      const invoices = semanticAdapter('dolibarr.invoice.semantic')
      expect(
        invoices.buildRequest(listIntent('dolibarr', 'invoice', 'latest_n', { date_range: period }))
          .query
      ).toEqual({
        limit: 3,
        sortfield: 't.datef',
        sortorder: 'DESC',
        sqlfilters: "(t.datef:>=:'2026-01-01') and (t.datef:<:'2026-04-01')",
      })
      expect(
        invoices.buildRequest(
          listIntent('dolibarr', 'invoice', 'search', { query: 'FA26', time_range: range })
        ).query.sqlfilters
      ).toBe("((t.ref:like:'%FA26%')) and ((t.datef:>=:'2026-01-01') and (t.datef:<:'2026-04-01'))")
      expect(
        semanticAdapter('dolibarr.customer.semantic').buildRequest(
          listIntent('dolibarr', 'customer', 'search', {
            date_range: { from: '2026-02-01T00:00:00.000Z' },
          })
        ).query.sqlfilters
      ).toBe("(t.datec:>=:'2026-02-01')")
    })

    it('maps the period to the documented Pipedrive note parameters', () => {
      expect(
        semanticAdapter('pipedrive.interaction.semantic').buildRequest(
          listIntent('pipedrive', 'interaction', 'search', { time_range: range })
        ).query
      ).toEqual({ limit: 3, start: 0, start_date: '2026-01-01', end_date: '2026-03-31' })
    })

    it('says so when the provider has no period parameter', () => {
      const intent = listIntent('pipedrive', 'contact', 'search', { date_range: period })
      const adapter = semanticAdapter('pipedrive.contact.semantic')
      expect(adapter.buildRequest(intent).query).toEqual({ limit: 3, start: 0 })
      expect(adapter.requiresProviderRead!(intent)).toBe(false)
      const notes = notesFor('pipedrive.contact.semantic', intent)
      expect(notes).toMatchObject([{ code: 'UNSUPPORTED_FILTER', field: 'date_range' }])
      expect(notes[0]!.message).toContain('NOT limited to that period')
    })

    it('reports time_range when date_range is set as well, and rejects impossible periods', () => {
      const adapter = semanticAdapter('dolibarr.invoice.semantic')
      const both = listIntent('dolibarr', 'invoice', 'latest_n', {
        date_range: period,
        time_range: { start: '2025-01-01T00:00:00.000Z', end: '2025-06-30T00:00:00.000Z' },
      })
      expect(adapter.buildRequest(both).query.sqlfilters).toContain('2026-01-01')
      expect(notesFor('dolibarr.invoice.semantic', both)).toMatchObject([
        { code: 'UNSUPPORTED_FILTER', field: 'time_range' },
      ])
      expect(() =>
        adapter.buildRequest(
          listIntent('dolibarr', 'invoice', 'latest_n', {
            date_range: { from: '2026-03-01T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z' },
          })
        )
      ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', field: 'date_range' }))
      expect(() =>
        adapter.buildRequest(
          listIntent('dolibarr', 'invoice', 'latest_n', { date_range: { from: 'yesterday' } })
        )
      ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', field: 'date_range' }))
    })

    it('reports time_range on the Moco aggregate, whose period is date_range only', () => {
      const intent = listIntent('moco', 'invoice', 'aggregate', {
        date_range: period,
        time_range: range,
      })
      expect(semanticAdapter('moco.invoice.semantic').buildRequest(intent).query).toMatchObject({
        date_from: '2026-01-01',
        date_to: '2026-03-31',
      })
      expect(notesFor('moco.invoice.semantic', intent)).toMatchObject([
        { code: 'UNSUPPORTED_FILTER', field: 'time_range' },
      ])
    })
  })

  describe('exact filters', () => {
    it('maps documented exact ids and enums to provider parameters', () => {
      const moco = semanticAdapter('moco.invoice.semantic')
      const mocoIntent = listIntent('moco', 'invoice', 'latest_n', {
        filters: { company_id: 991, status: 'paid, overdue', project_id: '12' },
      })
      expect(moco.buildRequest(mocoIntent).query).toEqual({
        page: 1,
        per_page: 3,
        sort_by: 'date desc',
        company_id: '991',
        status: 'paid,overdue',
        project_id: '12',
      })
      expect(moco.requiresProviderRead!(mocoIntent)).toBe(true)
      expect(notesFor('moco.invoice.semantic', mocoIntent)).toEqual([])

      expect(
        semanticAdapter('dolibarr.invoice.semantic').buildRequest(
          listIntent('dolibarr', 'invoice', 'latest_n', {
            filters: { socid: [12, 13], status: 'unpaid' },
          })
        ).query
      ).toMatchObject({ thirdparty_ids: '12,13', status: 'unpaid' })
      expect(
        semanticAdapter('dolibarr.customer.semantic').buildRequest(
          listIntent('dolibarr', 'customer', 'search', {
            filters: { type: 'supplier', category_id: 4 },
          })
        ).query
      ).toMatchObject({ mode: 4, category: '4' })
      const noteQuery = semanticAdapter('pipedrive.interaction.semantic').buildRequest(
        listIntent('pipedrive', 'interaction', 'search', {
          filters: { organization_id: 51, contact_id: 41, deal_id: '31' },
        })
      ).query
      expect(noteQuery).toMatchObject({ limit: 3, start: 0, org_id: '51', deal_id: '31' })
      // The contact id travels under the provider's own parameter name, as the fifth key.
      expect(Object.keys(noteQuery)).toHaveLength(5)
      expect(Object.values(noteQuery)).toContain('41')
    })

    it('rejects a value that cannot be the documented parameter instead of sending or dropping it', () => {
      for (const filters of [
        { company_id: 'Muehlhof' },
        { status: 'bezahlt' },
        { company_id: 991, customer_id: 992 },
      ]) {
        expect(() =>
          semanticAdapter('moco.invoice.semantic').buildRequest(
            listIntent('moco', 'invoice', 'latest_n', { filters })
          )
        ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', field: 'filters' }))
      }
      expect(() =>
        semanticAdapter('dolibarr.invoice.semantic').buildRequest(
          listIntent('dolibarr', 'invoice', 'latest_n', { filters: { socid: '12; drop' } })
        )
      ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', field: 'filters' }))
    })

    it('reports a name, an unknown key, and every filter on a read without exact filters', () => {
      const named = notesFor(
        'moco.invoice.semantic',
        listIntent('moco', 'invoice', 'latest_n', { filters: { customer: 'Muehlhof', color: 'x' } })
      )
      expect(named).toHaveLength(2)
      expect(named[0]).toMatchObject({ code: 'UNSUPPORTED_FILTER', field: 'filters' })
      expect(named[0]!.message).toContain('filters.customer')
      expect(named[0]!.message).toContain('pass it as query')
      expect(named[1]!.message).toContain('filters.color')
      expect(named[1]!.message).toContain('company_id')

      const contact = notesFor(
        'pipedrive.contact.semantic',
        listIntent('pipedrive', 'contact', 'search', { filters: { org_id: 51 } })
      )
      expect(contact).toMatchObject([{ code: 'UNSUPPORTED_FILTER', field: 'filters' }])
      expect(contact[0]!.message).toContain('supports no exact filters')
    })

    it('says on the synced copy that an exact filter was not applied there', () => {
      const intent = listIntent('pipedrive', 'interaction', 'search', { filters: { org_id: 51 } })
      expect(semanticAdapter('pipedrive.interaction.semantic').requiresProviderRead!(intent)).toBe(
        true
      )
      expect(notesFor('pipedrive.interaction.semantic', intent, 'synced')).toMatchObject([
        { code: 'UNSUPPORTED_FILTER', field: 'filters' },
      ])
    })

    it('does not narrow the Moco aggregate by a filter and says so', () => {
      const intent = listIntent('moco', 'invoice', 'aggregate', {
        date_range: period,
        filters: { company_id: 991 },
      })
      expect(
        semanticAdapter('moco.invoice.semantic').buildRequest(intent).query
      ).not.toHaveProperty('company_id')
      expect(notesFor('moco.invoice.semantic', intent)).toMatchObject([
        { code: 'UNSUPPORTED_FILTER', field: 'filters' },
      ])
    })
  })

  it('reports entities, which are names, on every collection adapter and both paths', () => {
    const entities = [{ kind: 'company', value: 'Muehlhof', role: 'unknown' }]
    for (const adapter of defaultSemanticConnectorAdapters()) {
      // Detail-only adapters deliberately ignore collection filters and accept no search mode.
      if (!adapter.capability_card.modes.some((mode) => mode === 'latest_n' || mode === 'search')) continue
      const entity = adapter.capability_card.entities[0]!
      const mode = adapter.capability_card.modes.includes('latest_n') ? 'latest_n' : 'search'
      const intent = listIntent(adapter.provider, entity, mode, { entities })
      for (const path of ['live', 'synced'] as const) {
        const notes = notesFor(adapter.adapter_id, intent, path)
        expect(notes).toMatchObject([{ code: 'UNSUPPORTED_FILTER', field: 'entities' }])
        expect(notes[0]!.message).toContain('Muehlhof')
      }
    }
  })

  it('adds nothing to a detail read', () => {
    const adapter = semanticAdapter('moco.invoice.semantic')
    const intent = {
      ...listIntent('moco', 'invoice', 'get_detail', {
        date_range: period,
        order_by: 'oldest_first',
        filters: { company_id: 991 },
      }),
      record_ref: 'moco:invoice:4711',
    }
    expect(adapter.buildRequest(intent)).toEqual({
      method: 'GET',
      path: '/invoices/4711',
      query: {},
    })
    expect(adapter.requiresProviderRead!(intent)).toBe(false)
  })
})

describe('invoice customer name resolution inputs', () => {
  const base = { operation: 'read', entity: 'invoice', result_level: 'preview', mode: 'latest_n' }

  it('takes the customer name from query, then a name filter, then a single company entity', () => {
    for (const source of [mocoInvoiceCustomerFilterSource, dolibarrInvoiceCustomerFilterSource]) {
      const id =
        source === mocoInvoiceCustomerFilterSource
          ? 'moco.invoice.semantic'
          : 'dolibarr.invoice.semantic'
      expect(source(id, { ...base, query: ' Muehlhof ', filters: { customer: 'Other' } })).toEqual({
        query: 'Muehlhof',
        field: 'query',
      })
      expect(source(id, { ...base, filters: { Customer: 'Muehlhof' } })).toEqual({
        query: 'Muehlhof',
        field: 'filters',
        key: 'Customer',
      })
      expect(
        source(id, { ...base, entities: [{ kind: 'company', value: 'Muehlhof', role: 'unknown' }] })
      ).toEqual({ query: 'Muehlhof', field: 'entities' })
      // Two entities, or a non-company one, are not one customer: nothing is guessed.
      expect(
        source(id, {
          ...base,
          entities: [
            { kind: 'company', value: 'Muehlhof', role: 'unknown' },
            { kind: 'company', value: 'Other AG', role: 'unknown' },
          ],
        })
      ).toBeNull()
      expect(
        source(id, {
          ...base,
          entities: [{ kind: 'account_email', value: 'maria@example.invalid', role: 'unknown' }],
        })
      ).toBeNull()
      expect(source(id, { ...base, mode: 'get_detail', query: 'Muehlhof' })).toBeNull()
      expect(source('pipedrive.contact.semantic', { ...base, query: 'Muehlhof' })).toBeNull()
    }
  })

  it('never lets a name override an exact customer id', () => {
    expect(
      mocoInvoiceCustomerFilterSource('moco.invoice.semantic', {
        ...base,
        query: 'Muehlhof',
        filters: { company_id: 991 },
      })
    ).toBeNull()
    expect(
      dolibarrInvoiceCustomerFilterSource('dolibarr.invoice.semantic', {
        ...base,
        query: 'Muehlhof',
        filters: { socid: 12 },
      })
    ).toBeNull()
    expect(
      mocoInvoiceCustomerFilterQuery('moco.invoice.semantic', {
        ...base,
        filters: { customer: 'Muehlhof' },
      })
    ).toBe('Muehlhof')
  })

  it('withdraws exactly the note of the input the name came from', () => {
    const adapter = semanticAdapter('moco.invoice.semantic')
    const intent = listIntent('moco', 'invoice', 'latest_n', {
      filters: { customer: 'Muehlhof', color: 'green' },
      entities: [{ kind: 'company', value: 'Muehlhof', role: 'unknown' }],
    })
    const warnings = adapter.normalize([], intent, liveContext).warnings
    const fromFilter = { query: 'Muehlhof', field: 'filters' as const, key: 'customer' }
    expect(
      warnings.filter((warning) => isInvoiceCustomerFilterNote(warning, fromFilter))
    ).toHaveLength(1)
    expect(
      warnings.filter((warning) =>
        isInvoiceCustomerFilterNote(warning, { query: 'Muehlhof', field: 'entities' })
      )
    ).toMatchObject([{ field: 'entities' }])
    expect(
      warnings.filter((warning) =>
        isInvoiceCustomerFilterNote(warning, { query: 'Muehlhof', field: 'query' })
      )
    ).toEqual([])
  })

  it('looks a Dolibarr customer up by name and alias and prefers customers', () => {
    expect(dolibarrCustomerLookupQuery('Muehlhof')).toEqual({
      sqlfilters: "(t.nom:like:'%Muehlhof%') or (t.name_alias:like:'%Muehlhof%')",
      limit: 25,
    })
    expect(dolibarrCustomerLookupQuery("');")).toBeNull()
    const selection = selectDolibarrCustomerThirdparty(
      [
        { id: 14, name: 'Muehlhof Zulieferer', client: '0', fournisseur: '1' },
        { id: 12, name: 'LD GmbH', name_alias: 'Muehlhof', client: '1' },
        { id: 13, name: 'Muehlhofschaftskammer', client: '3' },
        { id: 15, name: 'Unrelated AG', client: '1' },
      ],
      'muehlhof'
    )
    // The alias is an exact match; the shown name stays the thirdparty's own name.
    expect(selection.matched).toEqual({ id: '12', name: 'LD GmbH' })
    expect(selection.alternatives).toEqual([])
    expect(
      selectDolibarrCustomerThirdparty([{ id: 15, name: 'Unrelated AG' }], 'Muehlhof')
    ).toEqual({ matched: null, alternatives: [] })
  })

  it('reads the invoices of the resolved thirdparty without the free-text predicate', () => {
    const adapter = semanticAdapter('dolibarr.invoice.semantic')
    const intent = listIntent('dolibarr', 'invoice', 'search', {
      query: 'Muehlhof',
      date_range: { from: '2026-01-01T00:00:00.000Z', to: '2026-03-31T23:59:59.999Z' },
    })
    expect(adapter.buildRequest(intent).query.sqlfilters).toContain("t.ref:like:'%Muehlhof%'")
    expect(adapter.buildRequest(dolibarrInvoiceIntentForCustomer(intent, '12')).query).toEqual({
      limit: 3,
      sortfield: 't.datef',
      sortorder: 'DESC',
      thirdparty_ids: '12',
      sqlfilters: "(t.datef:>=:'2026-01-01') and (t.datef:<:'2026-04-01')",
    })
  })
})


describe('HubSpot contact admission (11.8 S5)', () => {
  const adapters = defaultSemanticConnectorAdapters()
  const hubspot = adapters.filter(adapter => adapter.provider === 'hubspot')
  const graph = new CapabilityGraphService({} as any, {} as any, adapters)
  const snapshot = {
    capabilities: adapters.map(adapter => ({
      available: true, connection: { id: 'connection-1' }, card: adapter.capability_card,
    })),
  } as any
  const resolve = (binding: ConnectorDefinitionBindingV1, connectorKey = 'hubspot', currentSnapshot = snapshot) =>
    graph.resolveConnectorDefinitionBinding({
      tenantId: 'tenant-1', legacyConnectionId: 'connection-1', connectorKey, binding,
    }, currentSnapshot)
  const revision = (manifest: unknown = hubspotDefinition): ConnectorDefinitionRevision => {
    const definition = parseConnectorDefinition(manifest)
    return {
      id: 'hubspot-definition', owner_scope: 'platform', tenant_id: null,
      connector_key: definition.connector_key, version: definition.version, state: 'published',
      manifest_json: definition, content_hash: connectorDefinitionContentHash(definition),
      created_by: null, published_by: null,
      created_at: '2026-11-15T00:00:00Z', published_at: '2026-11-15T00:00:00Z',
    }
  }
  const bindings = parseConnectorDefinition(hubspotDefinition).bindings
  const connection = (base_url: string) => ({
    id: 'connection-1', base_url, connector_key: 'hubspot', metadata_json: {},
  }) as any

  it('admits both published HubSpot bindings through the canonical graph and compiler', async () => {
    const compiled = await compilePublishedConnectorDefinition(revision(), { resolve })
    expect(Object.keys(compiled.operations)).toEqual(['contact.list', 'contact.get'])
    for (const binding of bindings) {
      const authority = await resolve(binding)
      expect(authority).toMatchObject({
        adapter_id: `hubspot.${binding.capability_id}`, adapter_version: '1.0.0',
        normalized_schema: 'crm.contact.v1',
      })
      expect(compiled.operations[binding.operation].bindings[0].adapter_id).toBe(authority!.adapter_id)
      expect(await resolve(binding, 'hubspot', { capabilities: [] } as any)).toBeNull()
      expect(await graph.resolveConnectorDefinitionBinding({
        tenantId: 'tenant-1', legacyConnectionId: 'other-connection', connectorKey: 'hubspot', binding,
      }, snapshot)).toBeNull()
    }
  })

  it.each(['crm.deal.search', 'crm.deal.read', 'crm.interaction.search', 'crm.activity.search', 'crm.deal.update'])(
    'denies HubSpot %s even when the corresponding Pipedrive capability is available', async capability_id => {
      expect(await resolve({ ...bindings[0], capability_id,
        operation: capability_id === 'crm.deal.update' ? 'deal.update' : 'contact.list' })).toBeNull()
    })

  it('denies unadmitted managed keys and preserves Pipedrive and custom contact authority', async () => {
    for (const key of ['salesforce', 'unreviewed']) expect(await resolve(bindings[0], key)).toBeNull()
    for (const binding of bindings) {
      expect(await resolve(binding, 'pipedrive')).toMatchObject({
        adapter_id: `pipedrive.${binding.capability_id}`,
        allowed_parameters: {
          [binding.operation]: binding.operation === 'contact.list'
            ? { path_parameters: [], query_parameters: ['limit', 'cursor'], required_pagination: {
                kind: 'cursor', request_parameter: 'cursor', response_cursor_path: 'additional_data.next_cursor',
                terminal_when: 'cursor_is_null',
              } }
            : { path_parameters: ['id'], query_parameters: [], required_pagination: { kind: 'none' } },
        },
      })
      const operation = binding.operation.replace('contact.', 'customer.')
      expect(await resolve({ ...binding, operation }, 'custom.test-118')).toMatchObject({
        adapter_id: binding.operation === 'contact.list' ? 'custom.rest.contact.search' : 'custom.rest.contact.read',
        allowed_parameters: { [operation]: {
          query_parameters: operation === 'customer.list' ? ['limit', 'cursor'] : [],
          required_fields: ['external_id', 'title'],
        } },
      })
    }
  })

  it.each(['properties', 'associations', 'path', 'composition', 'write'])(
    'rejects a published HubSpot read definition widened by %s', async mutation => {
      const manifest = structuredClone(hubspotDefinition) as any
      const operation = manifest.operations['contact.list']
      if (mutation === 'properties' || mutation === 'associations') operation.query_parameters.push(mutation)
      if (mutation === 'path') operation.path = '/crm/v3/objects/companies'
      if (mutation === 'composition') operation.read_composition = PIPEDRIVE_DEAL_DISCUSSION_COMPOSITION
      if (mutation === 'write') operation.method = 'POST'
      await expect((async () => compilePublishedConnectorDefinition(revision(manifest), { resolve }))()).rejects.toThrow()
    })

  it('binds only HTTPS on the exact HubSpot host and keeps provider/resource boundaries', () => {
    expect(hubspot.map(adapter => adapter.adapter_id)).toEqual(['hubspot.crm.contact.search', 'hubspot.crm.contact.read'])
    for (const adapter of hubspot) {
      expect(adapter.matchesConnection(connection('https://api.hubapi.com'))).toBe(true)
      for (const url of ['https://api.hubapi.com.evil.example', 'https://api.hubapi.com:8443',
        'http://api.hubapi.com', 'https://api.pipedrive.com', 'https://evil.example', 'invalid']) {
        expect(adapter.matchesConnection(connection(url)), url).toBe(false)
      }
      const operationKey = adapter.adapter_id.endsWith('search') ? 'contact.list' : 'contact.get'
      const operation = hubspotDefinition.operations[operationKey]
      const resource = { id: 'resource', resource_key: operationKey, display_name: 'TEST',
        operations: [{ method: 'GET', path: operation.path }] }
      expect(adapter.matchesResource(resource)).toBe(true)
      expect(adapter.matchesResource({ ...resource, operations: [{ method: 'POST', path: operation.path }] })).toBe(false)
      expect(adapter.matchesResource({ ...resource, operations: [{ method: 'GET', path: '/other' }] })).toBe(false)
      expect(adapter.canHandle({ operation: 'write', provider: 'hubspot', entity: 'contact', mode: 'search' })).toBe(false)
    }
    for (const adapter of adapters.filter(adapter => adapter.provider === 'pipedrive')) {
      expect(adapter.matchesConnection(connection('https://api.hubapi.com'))).toBe(false)
    }
  })

  it('reads provider pages through the admitted definition, preserves continuation and normalizes contact previews', async () => {
    const published = revision()
    const compiled = await compilePublishedConnectorDefinition(published, { resolve })
    const bodies = [{ results: [{ id: '118', properties: { firstname: 'TEST', lastname: 'Kontakt',
      email: 'sara.test_user+test118@gmail.com' }, createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-15T10:00:00Z' }],
      paging: { next: { after: '119', link: 'https://evil.example/ignored' } } },
      { results: [{ id: '119', properties: { firstname: null, lastname: null, email: 'sara.test_user+test119@gmail.com' } }] }]
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => new Response(JSON.stringify(bodies.shift()), {
      status: 200, headers: { 'content-type': 'application/json' },
    }))
    const http = new UniversalConnectorHttpClient(async () => [{ address: '93.184.216.34', family: 4 }], fetch as any)
    const reader = new GenericHttpAdapter({ resolveRead: async () => ({
      connection: { id: 'connection-1', tenantId: 'tenant-1', connectorKey: 'hubspot',
        definitionRevisionId: published.id, baseOrigin: 'https://api.hubapi.com', configRevision: 1, credentialRevision: 1 },
      compiledDefinition: compiled, auth: { mode: 'bearer', apiKey: 'fixture-test-token' },
    }) }, http)
    const adapter = hubspot[0]
    const intent = { operation: 'read', provider: 'hubspot', entity: 'contact', mode: 'search', count: 1 }
    const request = adapter.buildRequest(intent)
    expect(request).toMatchObject({ method: 'GET', path: '/crm/v3/objects/contacts', query: { limit: 1 } })
    expect(adapter.buildRequest({ ...intent, count: 100 }).query).toEqual({ limit: 100 })
    const read = (cursor: string | null) => reader.executeRead({
      context: { tenant_id: 'tenant-1', principal: { kind: 'human', id: 'actor', on_behalf_of_user_id: null },
        hat_id: null, trace_id: 'trace-118', server_run_lineage_id: null },
      binding: { connection_id: 'connection-1', capability_id: 'crm.contact.search', capability_version: '1.0.0',
        definition_id: published.id, definition_hash: published.content_hash, operation_key: 'contact.list',
        adapter_id: adapter.adapter_id, adapter_version: '1.0.0', config_revision: 1, credential_revision: 1 },
      parameters: request.query, cursor,
    })
    const first = await read(null)
    expect(first.has_more).toBe(true)
    expect(first.continuation).toEqual({ kind: 'provider_cursor', value: '119' })
    expect(adapter.normalize(first.records, intent, context).records[0]).toMatchObject({
      ref: 'hubspot:contact:118', title: 'TEST Kontakt', date: '2026-11-01T10:00:00Z',
    })
    const replay = adapter.captureReplayInput!([{ ...first.records[0],
      properties: { ...(first.records[0] as any).properties, unrelated_secret: 'never-expose' } }], intent, context, 'live')
    expect(adapter.replayNormalization!(replay).records).toEqual(adapter.normalize(first.records, intent, context).records)
    expect(JSON.stringify(replay)).not.toContain('never-expose')
    const last = await read(first.continuation!.value)
    expect(String(fetch.mock.calls[1]?.[0])).toBe('https://api.hubapi.com/crm/v3/objects/contacts?limit=1&after=119')
    expect(last.continuation).toBeNull()
    // S7 owns this opt-in; the same S5 proof applies before and after that dependency lands.
    const terminalFlag = (compiled.operations['contact.list'].pagination as { cursor_absent_means_end?: boolean }).cursor_absent_means_end
    expect(last.has_more).toBe(terminalFlag ? false : null)
    expect(adapter.normalize(last.records, intent, context).records[0].title).toBe('sara.test_user+test119@gmail.com')
    const detailIntent = { ...intent, mode: 'get_detail', record_ref: 'hubspot:contact:118' }
    const detailOperation = hubspotDefinition.operations['contact.get']
    expect(hubspot[1].buildRequestForResource(detailIntent, { id: 'detail', resource_key: 'contact.get',
      display_name: 'TEST', operations: [{ method: 'GET', path: detailOperation.path }] })).toMatchObject({
        path: '/crm/v3/objects/contacts/118', query: {},
      })
  })
})
