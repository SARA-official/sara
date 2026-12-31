import { createRoot } from 'react-dom/client'
import '../../src/app/globals.css'
import { AtomicContextPanel } from '../../src/components/knowledge/AtomicContextPanel'
import { atomicContextFixture } from '../../src/components/knowledge/__tests__/atomic-context-test-fixture'

type FixtureState = 'loading' | 'empty' | 'partial' | 'error' | 'disabled'

const base = atomicContextFixture()
const conflicting = {
  ...base.units[0].assertion,
  unit_id: '10000000-0000-4000-8000-000000000099',
  value:
    'The current document version has a conflicting approval state that remains unresolved pending source review.',
}
const partial = atomicContextFixture({
  status: 'partial',
  units: [
    {
      ...base.units[0],
      assertion: {
        ...base.units[0].assertion,
        value:
          'A deliberately long but bounded current unit value verifies that semantic text wraps within the available panel width on narrow screens.',
      },
    },
  ],
  contradictions: [
    {
      contradiction_group_id: '10000000-0000-4000-8000-000000000098',
      head: { ...base.units[0].head, exposure_state: 'contested' },
      assertions: [base.units[0].assertion, conflicting],
      omitted_assertion_count: 2,
    },
  ],
  coverage: {
    ...base.coverage,
    status: 'partial',
    contradiction_count: 1,
    omitted_head_count: 4,
    continuation_available: true,
    missing_sources: [{ reason_code: 'MISSING_LINEAGE', count: 2 }],
    limitations: ['COVERAGE_INCOMPLETE', 'VISUAL_VERIFICATION_PENDING'],
  },
  freshness: { ...base.freshness, state: 'mixed' },
  omissions: {
    ...base.omissions,
    total_count: 4,
    missing_source_count: 2,
    incomplete_head_count: 2,
  },
  omitted_count: 4,
  continuation_ref: '9'.repeat(64),
  prepared_generation: { ...base.prepared_generation, state: 'mixed' },
})

function Fixture() {
  const state =
    (new URLSearchParams(window.location.search).get('state') as FixtureState | null) || 'partial'
  const common = { variant: 'card' as const }

  return (
    <main
      data-fixture-state={state}
      style={{ minHeight: '100vh', background: '#f1f5f9', padding: '16px' }}
    >
      <div style={{ width: '100%', maxWidth: '1120px', margin: '0 auto' }}>
        {state === 'loading' ? <AtomicContextPanel {...common} mode="loading" /> : null}
        {state === 'error' ? (
          <AtomicContextPanel
            {...common}
            mode="error"
            message="The bounded read failed safely."
            onRetry={() => undefined}
          />
        ) : null}
        {state === 'disabled' ? (
          <AtomicContextPanel
            {...common}
            mode="disabled"
            message="The server capability is disabled."
          />
        ) : null}
        {state === 'empty' ? (
          <AtomicContextPanel
            {...common}
            mode="ready"
            context={atomicContextFixture({
              status: 'unknown',
              units: [],
              contradictions: [],
              coverage: { ...base.coverage, status: 'unavailable', current_unit_count: 0 },
            })}
          />
        ) : null}
        {state === 'partial' ? (
          <AtomicContextPanel
            {...common}
            mode="ready"
            context={partial}
            onLoadMore={() => undefined}
          />
        ) : null}
      </div>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
