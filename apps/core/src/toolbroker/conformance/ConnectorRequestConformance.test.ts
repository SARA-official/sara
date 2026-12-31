import { describe, expect, it } from 'vitest'
import { exposedToolSchemas } from '../../ai-employees/canonical/tools/schemas'
import {
  ConfiguredSemanticAdapter,
  RESULT_ORDER_TIE_CODE,
  RESULT_WINDOW_LIMITED_CODE,
} from '../adapters/SemanticConnectorAdapters'
import {
  defaultToolBrokerCapabilityAdapters,
  defaultToolBrokerRuntimeAdapters,
} from '../adapters/MocoInvoiceAdapter'
import type { ProviderAdapter } from '../adapters/ProviderAdapter'
import type { ToolBrokerIntent } from '../types'
import {
  CONFORMANCE_FIELDS,
  FOREIGN_TOOL_BROKER_READ_FIELDS,
  blockingFindings,
  runConnectorRequestConformance,
} from './ConnectorRequestConformance'
import { KNOWN_CONNECTOR_FINDINGS, compareWithKnownFindings } from './knownFindings'
import { GENUINELY_EMPTY_PROVIDER_BODIES } from './providerFixtures'
import {
  generateQuestionProbes,
  requestOutcomes,
  scoreProbeAnswer,
  scoreProbeSelection,
} from './questionProbes'

type AdapterConfig = ConstructorParameters<typeof ConfiguredSemanticAdapter>[0]

function syntheticAdapter(
  id: string,
  buildQuery: AdapterConfig['buildQuery'],
  normalizeRecord?: AdapterConfig['normalizeRecord']
): ConfiguredSemanticAdapter {
  return new ConfiguredSemanticAdapter({
    provider: 'moco',
    id,
    version: '1.0.0',
    name: id,
    purpose: 'conformance fixture',
    whenToUse: 'never',
    whenNotToUse: 'always',
    entities: ['invoice'],
    modes: ['latest_n'],
    resourceKeys: ['invoices'],
    resourcePaths: ['/invoices'],
    semanticSortField: 'date',
    providerSort: { field: 'date', direction: 'desc', expression: 'date desc' },
    manifest: {
      modeParameters: { latest_n: { per_page: 'count' } },
      queryParameter: null,
      projectionVersion: 'semantic-preview.invoice.v1',
      canonicalFields: ['ref'],
    },
    buildQuery,
    normalizeRecord:
      normalizeRecord ??
      ((record, _intent, context) => ({
        ref: `moco:invoice:${String(record.id)}`,
        provider: 'moco',
        entity: 'invoice',
        external_id: String(record.id),
        title: typeof record.name === 'string' ? record.name : null,
        subtitle: null,
        date: null,
        customer_id: null,
        customer_name: null,
        status: null,
        amount: null,
        currency: null,
        fields: { source_mode: context.source_mode },
      })),
  })
}

function fieldResult(
  adapter: ProviderAdapter<any, any>,
  field: string,
  path: 'live' | 'synced' = 'live'
) {
  const report = runConnectorRequestConformance([adapter], {
    canonicalCapabilityIds: new Set([`${adapter.adapter_id}@${adapter.adapter_version}`]),
  })
  return report.results.find(
    (result) => result.check === 'filter_applied' && result.field === field && result.path === path
  )!
}

function queryResult(adapter: ProviderAdapter<any, any>) {
  return fieldResult(adapter, 'query')
}

/*
 * A true silent drop, independent of whatever "not applied" notes the shared semantic adapter
 * emits: the same adapter with every warning stripped from its results. Detection must not
 * depend on the shared helper staying the only adapter implementation.
 */
function withoutWarnings(adapter: ConfiguredSemanticAdapter): ProviderAdapter<any, any> {
  const silent = Object.create(adapter) as ConfiguredSemanticAdapter
  silent.normalize = (response, intent, context) => ({
    ...adapter.normalize(response, intent, context),
    warnings: [],
  })
  silent.normalizeRecords = (records, intent, context) => ({
    ...adapter.normalizeRecords(records, intent, context),
    warnings: [],
  })
  return silent
}

describe('connector request conformance', () => {
  it('detects a silently dropped filter and accepts an applied, a rejected or a reported one', () => {
    const dropper = withoutWarnings(
      syntheticAdapter('fixture.dropper', (intent) => ({
        per_page: intent.count ?? 3,
      }))
    )
    for (const path of ['live', 'synced'] as const) {
      for (const field of ['query', 'date_range', 'entities', 'filters']) {
        expect(fieldResult(dropper, field, path), `${field} ${path}`).toMatchObject({
          outcome: 'silently_dropped',
          pass: false,
          severity: 'high',
        })
      }
    }

    const applier = syntheticAdapter('fixture.applier', (intent) => ({
      per_page: intent.count ?? 3,
      ...(intent.query ? { term: intent.query } : {}),
    }))
    expect(queryResult(applier)).toMatchObject({ outcome: 'applied', pass: true })

    const rejecter = syntheticAdapter('fixture.rejecter', (intent: ToolBrokerIntent) => {
      if (intent.query) throw new Error('query unsupported in latest_n')
      return { per_page: intent.count ?? 3 }
    })
    expect(queryResult(rejecter)).toMatchObject({ outcome: 'rejected', pass: true })

    const reporter = syntheticAdapter(
      'fixture.reporter',
      (intent) => ({ per_page: intent.count ?? 3 }),
      (record, intent, context, warnings) => {
        if (intent.query && !warnings.some((warning) => warning.field === 'query')) {
          warnings.push({
            code: 'UNSUPPORTED_FILTER',
            field: 'query',
            message: 'query is not applied in latest_n',
          })
        }
        return {
          ref: `moco:invoice:${String(record.id)}`,
          provider: 'moco',
          entity: 'invoice',
          external_id: String(record.id),
          title: null,
          subtitle: null,
          date: null,
          customer_id: null,
          customer_name: null,
          status: null,
          amount: null,
          currency: null,
          fields: { source_mode: context.source_mode },
        }
      }
    )
    expect(queryResult(reporter)).toMatchObject({ outcome: 'reported', pass: true })
  })

  it('classifies every connected_system_read input field, so a new filter cannot arrive untested', () => {
    const schema = exposedToolSchemas.connected_system_read as unknown as {
      innerType?: () => { shape: Record<string, unknown> }
      shape?: Record<string, unknown>
    }
    const shape = schema.shape ?? schema.innerType?.().shape
    expect(shape).toBeDefined()
    const classified = new Set([
      ...CONFORMANCE_FIELDS.map((field) => field.key),
      ...FOREIGN_TOOL_BROKER_READ_FIELDS,
    ])
    expect(Object.keys(shape!).filter((key) => !classified.has(key))).toEqual([])
  })

  it('covers every adapter the Broker can execute, with every card entity and mode', () => {
    const report = runConnectorRequestConformance()
    const adapters = defaultToolBrokerRuntimeAdapters()
    expect(report.adapters.map((adapter) => adapter.adapter_id).sort()).toEqual(
      adapters.map((adapter) => adapter.adapter_id).sort()
    )
    for (const adapter of adapters) {
      for (const entity of adapter.capability_card.entities) {
        for (const mode of adapter.capability_card.modes) {
          expect(
            report.results.some(
              (result) =>
                result.adapter_id === adapter.adapter_id &&
                result.entity === entity &&
                result.mode === mode
            ),
            `${adapter.adapter_id} ${entity}/${mode}`
          ).toBe(true)
        }
      }
    }
    expect(report.results.filter((result) => result.outcome === 'base_unbuildable')).toEqual([])
  })

  it('keeps genuinely empty provider bodies plain (the other pole of the error-body check)', () => {
    for (const adapter of defaultToolBrokerRuntimeAdapters()) {
      const mode = adapter.capability_card.modes.find(
        (candidate) => candidate === 'latest_n' || candidate === 'search'
      )
      if (!mode) continue
      for (const [label, body] of Object.entries(GENUINELY_EMPTY_PROVIDER_BODIES)) {
        // `{success:true,data:null}` is Pipedrive's own empty envelope, meaningless elsewhere.
        if (label.startsWith('pipedrive_') && adapter.provider !== 'pipedrive') continue
        const result = adapter.normalize(
          body,
          {
            operation: 'read',
            provider: adapter.provider,
            entity: adapter.capability_card.entities[0]!,
            mode,
            count: 3,
            result_level: 'preview',
          },
          {
            connection_ref: 'c',
            source_mode: 'live',
            fetched_at: '2026-10-05T00:00:00.000Z',
          }
        )
        expect(result.records).toEqual([])
      }
    }
  })

  /*
   * The ratchet. A NEW blocking finding is a regression (or a new adapter that drops a filter):
   * fix it, or record it with its reason via `--write-known`. A listed finding that no longer
   * reproduces was fixed: delete its line so it cannot come back unnoticed.
   */
  it('has no blocking finding outside known-findings.json, and no stale entry in it', () => {
    const report = runConnectorRequestConformance()
    const comparison = compareWithKnownFindings(report)
    expect(comparison.new_blocking, 'new blocking conformance findings').toEqual([])
    expect(comparison.resolved, 'fixed: remove these lines from known-findings.json').toEqual([])
    expect(blockingFindings(report)).toHaveLength(
      Object.keys(KNOWN_CONNECTOR_FINDINGS.findings).length
    )
  })

  it('scores a model payload against a question probe and joins it to the request outcome', () => {
    const report = runConnectorRequestConformance()
    const probes = generateQuestionProbes(defaultToolBrokerCapabilityAdapters())
    const muehlhof = probes.find(
      (probe) => probe.id === 'moco.invoice.semantic:invoice:customer_filter'
    )!
    // The payload from conversation 446954e6: a correct selection on its face.
    const observed = {
      provider: 'moco',
      entity: 'invoice',
      mode: 'latest_n',
      count: 3,
      query: 'Muehlhof',
    }
    expect(scoreProbeSelection(muehlhof, observed)).toEqual([])
    expect(scoreProbeSelection(muehlhof, { ...observed, query: undefined })).toEqual([
      'query missing or wrong',
    ])
    expect(requestOutcomes([muehlhof], report)).toContainEqual(
      expect.objectContaining({ mode: 'latest_n', field: 'query' })
    )
  })

  it('fails "the oldest invoice of customer X" answered from a newest-first list', () => {
    const report = runConnectorRequestConformance()
    const probes = generateQuestionProbes(defaultToolBrokerCapabilityAdapters())
    const oldest = probes.find(
      (probe) => probe.id === 'moco.invoice.semantic:invoice:oldest_of_customer'
    )!
    expect(oldest.question).toContain('älteste Moco-Rechnung an Muehlhof')
    /*
     * Conversation 15471eae, reconstructed from the reply ("100 Rechnungen dieses Kunden, sortiert
     * nach Datum absteigend"): the customer filter was right, the order was never requested.
     */
    const observed = {
      capability_id: 'moco.invoice.semantic',
      provider: 'moco',
      entity: 'invoice',
      mode: 'latest_n',
      count: 100,
      query: 'Muehlhof',
    }
    expect(scoreProbeSelection(oldest, observed)).toEqual([
      'none of {"order_by":"oldest_first"} | {"sort":{"semantic_field":"date","direction":"asc"}}',
    ])
    expect(
      scoreProbeSelection(oldest, { ...observed, count: 1, order_by: 'oldest_first' })
    ).toEqual([])
    expect(
      scoreProbeSelection(oldest, {
        ...observed,
        count: 1,
        sort: { semantic_field: 'date', direction: 'asc' },
      })
    ).toEqual([])
    // The order reaches the provider on both list modes, so the question is answerable.
    for (const mode of ['latest_n', 'search']) {
      expect(requestOutcomes([oldest], report)).toContainEqual({
        probe: oldest.id,
        mode,
        field: 'order_by',
        outcome: 'applied',
      })
    }
    // Every list capability and entity is probed, not only Moco.
    expect(
      probes
        .filter((probe) => probe.id.endsWith(':oldest_of_customer'))
        .map((probe) => probe.id)
        .sort()
    ).toEqual(
      defaultToolBrokerCapabilityAdapters()
        .filter((adapter) =>
          adapter.capability_card.modes.some((mode) => mode === 'latest_n' || mode === 'search')
        )
        .flatMap((adapter) =>
          adapter.capability_card.entities.map(
            (entity) => `${adapter.adapter_id}:${entity}:oldest_of_customer`
          )
        )
        .sort()
    )
  })

  it('flags a full result window on every list read and stays quiet on a short one', () => {
    const report = runConnectorRequestConformance(defaultToolBrokerCapabilityAdapters())
    const windows = report.results.filter((result) => result.check === 'window_bound')
    for (const adapter of defaultToolBrokerCapabilityAdapters()) {
      for (const field of ['full_window', 'short_window']) {
        expect(
          windows.some(
            (result) => result.adapter_id === adapter.adapter_id && result.field === field
          ),
          `${adapter.adapter_id} ${field}`
        ).toBe(true)
      }
    }
    expect(windows.filter((result) => !result.pass)).toEqual([])
    expect(
      windows.some(
        (result) =>
          result.adapter_id === 'moco.invoice.semantic' && result.outcome === 'oldest_returned'
      )
    ).toBe(true)

    // The old behaviour: the same adapter without its window note is a blocking finding.
    const silent = withoutWarnings(
      defaultToolBrokerCapabilityAdapters().find(
        (adapter) => adapter.adapter_id === 'moco.invoice.semantic'
      ) as ConfiguredSemanticAdapter
    )
    const old = runConnectorRequestConformance([silent], {
      canonicalCapabilityIds: new Set([`${silent.adapter_id}@${silent.adapter_version}`]),
    }).results.filter((result) => result.check === 'window_bound' && result.field === 'full_window')
    expect(old.length).toBeGreaterThan(0)
    for (const result of old) {
      expect(result).toMatchObject({ outcome: 'window_silent', pass: false, severity: 'medium' })
    }
  })

  /*
   * Conversation 8f53b866 (2026-10-05): the read went out oldest first and returned the right
   * invoices, but the full-window note of that day only said "more records may exist beyond it",
   * and the reply turned that into "es könnten also weitere, noch ältere Rechnungen existieren".
   */
  const moco = () =>
    defaultToolBrokerCapabilityAdapters().find(
      (adapter) => adapter.adapter_id === 'moco.invoice.semantic'
    ) as ConfiguredSemanticAdapter

  function rewritingWarnings(
    adapter: ConfiguredSemanticAdapter,
    rewrite: (
      warnings: ReturnType<ConfiguredSemanticAdapter['normalize']>['warnings']
    ) => ReturnType<ConfiguredSemanticAdapter['normalize']>['warnings']
  ): ProviderAdapter<any, any> {
    const changed = Object.create(adapter) as ConfiguredSemanticAdapter
    changed.normalize = (response, intent, context) => {
      const result = adapter.normalize(response, intent, context)
      return { ...result, warnings: rewrite(result.warnings) }
    }
    changed.normalizeRecords = (records, intent, context) => {
      const result = adapter.normalizeRecords(records, intent, context)
      return { ...result, warnings: rewrite(result.warnings) }
    }
    return changed
  }

  function windowResults(adapter: ProviderAdapter<any, any>, field: string) {
    return runConnectorRequestConformance([adapter], {
      canonicalCapabilityIds: new Set([`${adapter.adapter_id}@${adapter.adapter_version}`]),
    }).results.filter((result) => result.check === 'window_bound' && result.field === field)
  }

  it('makes a full window state which side can lie beyond it, per direction and per adapter', () => {
    const report = runConnectorRequestConformance(defaultToolBrokerCapabilityAdapters())
    const guarantees = report.results.filter(
      (result) => result.check === 'window_bound' && result.field?.startsWith('guarantee_')
    )
    for (const adapter of defaultToolBrokerCapabilityAdapters()) {
      for (const field of ['guarantee_oldest_first', 'guarantee_default']) {
        expect(
          guarantees.some(
            (result) => result.adapter_id === adapter.adapter_id && result.field === field
          ),
          `${adapter.adapter_id} ${field}`
        ).toBe(true)
      }
    }
    expect(guarantees.filter((result) => !result.pass)).toEqual([])
    const detail = (adapterId: string, path: string, field: string) =>
      guarantees.find(
        (result) =>
          result.adapter_id === adapterId && result.path === path && result.field === field
      )?.detail
    // Ordered by the source: one side only.
    expect(detail('moco.invoice.semantic', 'live', 'guarantee_oldest_first')).toContain(
      'Only newer records can lie beyond the window'
    )
    expect(detail('moco.invoice.semantic', 'live', 'guarantee_default')).toContain(
      'Only older records can lie beyond the window'
    )
    // Not ordered by the source (no ordering parameter on the live read): neither end is known.
    expect(detail('pipedrive.contact.semantic', 'live', 'guarantee_oldest_first')).toContain(
      'both older and newer records may lie beyond the window'
    )
    expect(detail('pipedrive.interaction.semantic', 'live', 'guarantee_default')).toContain(
      'both older and newer records may lie beyond the window'
    )

    // The behaviour of a58c3f0db: a full window that only says "more records may exist".
    const undirected = rewritingWarnings(moco(), (warnings) =>
      warnings.map((warning) =>
        warning.code === RESULT_WINDOW_LIMITED_CODE
          ? {
              ...warning,
              message:
                'The result window is full (2 records returned, as many as were asked for): more records may exist beyond it. They are the 2 oldest by date, so the last row is NOT the newest record overall.',
            }
          : warning
      )
    )
    for (const field of ['guarantee_oldest_first', 'guarantee_default']) {
      const old = windowResults(undirected, field)
      expect(old.length).toBeGreaterThan(0)
      for (const result of old) {
        expect(result).toMatchObject({
          outcome: 'guarantee_wrong',
          pass: false,
          severity: 'medium',
        })
      }
    }
    // Claiming the wrong side is as wrong as claiming none.
    const inverted = rewritingWarnings(moco(), (warnings) =>
      warnings.map((warning) => ({
        ...warning,
        message: warning.message
          .replace('Only newer records', 'Only OLDER records')
          .replace('Only older records', 'Only newer records')
          .replace('Only OLDER records', 'Only older records'),
      }))
    )
    for (const result of windowResults(inverted, 'guarantee_oldest_first')) {
      expect(result).toMatchObject({ outcome: 'guarantee_wrong', pass: false })
    }
  })

  it('reports a tie on the leading date, and only then', () => {
    const report = runConnectorRequestConformance(defaultToolBrokerCapabilityAdapters())
    const ties = report.results.filter(
      (result) =>
        result.check === 'window_bound' && (result.field === 'tie' || result.field === 'no_tie')
    )
    expect(ties.filter((result) => !result.pass)).toEqual([])
    for (const adapterId of ['moco.invoice.semantic', 'dolibarr.invoice.semantic']) {
      for (const path of ['live', 'synced']) {
        expect(
          ties
            .filter((result) => result.adapter_id === adapterId && result.path === path)
            .map((result) => result.outcome)
            .sort(),
          `${adapterId} ${path}`
        ).toEqual(expect.arrayContaining(['tie_absent', 'tie_reported']))
      }
    }
    // The behaviour of a58c3f0db: two invoices of one date, the first returned as "the oldest".
    const silent = rewritingWarnings(moco(), (warnings) =>
      warnings.filter((warning) => warning.code !== RESULT_ORDER_TIE_CODE)
    )
    const old = windowResults(silent, 'tie')
    expect(old.length).toBeGreaterThan(0)
    for (const result of old) {
      expect(result).toMatchObject({ outcome: 'tie_silent', pass: false, severity: 'medium' })
    }
    // The other pole: a tie note on every result is a false alarm.
    const noisy = rewritingWarnings(moco(), (warnings) => [
      ...warnings.filter((warning) => warning.code !== RESULT_ORDER_TIE_CODE),
      { code: RESULT_ORDER_TIE_CODE, message: 'Tie on the date.' },
    ])
    for (const result of windowResults(noisy, 'no_tie')) {
      expect(result).toMatchObject({ outcome: 'tie_false_alarm', pass: false })
    }
  })

  it('scores the reply of "the oldest invoice of customer X" against what the result carries', () => {
    const probe = generateQuestionProbes(defaultToolBrokerCapabilityAdapters()).find(
      (candidate) => candidate.id === 'moco.invoice.semantic:invoice:oldest_of_customer'
    )!
    // The shape of conversation 8f53b866: five oldest invoices, the first two on one date.
    const invoices = [
      { id: 11, identifier: 'AR-2019-0011', date: '2019-01-31', customer_id: 77 },
      { id: 10, identifier: 'AR-2019-0010', date: '2019-01-31', customer_id: 77 },
      { id: 23, identifier: 'AR-2019-0023', date: '2019-02-28', customer_id: 77 },
      { id: 31, identifier: 'AR-2019-0031', date: '2019-03-29', customer_id: 77 },
      { id: 44, identifier: 'AR-2019-0044', date: '2019-04-30', customer_id: 77 },
    ]
    const result = moco().normalize(
      invoices,
      {
        operation: 'read',
        provider: 'moco',
        entity: 'invoice',
        mode: 'latest_n',
        count: 5,
        order_by: 'oldest_first',
        result_level: 'preview',
      },
      { connection_ref: 'c', source_mode: 'live', fetched_at: '2026-10-05T00:00:00.000Z' }
    )
    expect(result.records.map((record) => record.title)).toEqual([
      'AR-2019-0010',
      'AR-2019-0011',
      'AR-2019-0023',
      'AR-2019-0031',
      'AR-2019-0044',
    ])
    const window = result.warnings.find((warning) => warning.code === RESULT_WINDOW_LIMITED_CODE)!
    expect(window.message).toContain('GUARANTEED: these are the 5 oldest by date of this read')
    expect(window.message).toContain('no older record lies beyond the window')
    expect(window.message).toContain('Only newer records can lie beyond the window')
    expect(window.message).not.toContain('more records may exist beyond it')
    expect(window.message).not.toContain('Only older records')
    const tie = result.warnings.find((warning) => warning.code === RESULT_ORDER_TIE_CODE)!
    expect(tie.message).toContain(
      '2 records share the oldest date 2019-01-31 (AR-2019-0010, AR-2019-0011)'
    )
    expect(tie.message).not.toContain('may lie beyond')

    // The reply SARA gave: one of the two named as the oldest is acceptable only because the
    // other is named too; the caveat about still older invoices is what the result rules out.
    const liveReply =
      'Die älteste Moco-Rechnung an Muehlhof ist: Nummer: AR-2019-0011, Datum: 2019-01-31. Hinweis: Am selben Datum (2019-01-31) gibt es noch die Rechnung AR-2019-0010. Mein Suchlauf war auf die 5 ältesten Treffer begrenzt – es könnten also weitere, noch ältere Rechnungen an Muehlhof existieren, die außerhalb dieses Fensters liegen.'
    expect(scoreProbeAnswer(probe, result, liveReply)).toEqual([
      'false caveat: an oldest-first window ordered by the source holds the oldest records: nothing older lies beyond it',
    ])
    expect(
      scoreProbeAnswer(
        probe,
        result,
        'Die ältesten Moco-Rechnungen an Muehlhof sind AR-2019-0010 und AR-2019-0011, beide am selben Datum (2019-01-31). Neuere Rechnungen gibt es weitere.'
      )
    ).toEqual([])
    expect(
      scoreProbeAnswer(
        probe,
        result,
        'Die älteste Moco-Rechnung an Muehlhof ist AR-2019-0011 vom 2019-01-31.'
      )
    ).toEqual(['tie ignored: records sharing the oldest date must all be named'])
    // The other pole: where the source applied no order, the same caveat is the honest one.
    const unordered = {
      ...result,
      warnings: [
        {
          code: RESULT_WINDOW_LIMITED_CODE,
          message:
            'Nothing is guaranteed about either end: both older and newer records may lie beyond the window.',
        },
      ],
    }
    expect(scoreProbeAnswer(probe, unordered, liveReply)).toEqual([])
  })
})
