import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import enSettings from '@/../messages/en/settings.json'
import { fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  confirmCapabilityChange,
  getAtomicUnitDetail,
  getPlatformCapabilityDetail,
  getQualityLifecycleDetail,
  isGovernanceCatalogUnavailable,
  listPlatformCapabilities,
  listQualitySummarySelectors,
  previewCapabilityChange,
  previewGovernedAction,
  ReviewCenterAdvancedRequestError,
  searchAtomicUnits,
  type AtomicUnitDetail,
  type CapabilityDetail,
  type HumanLabel,
  type QualityLifecycleDetail as QualityDetail,
} from '@/lib/api/review-center-advanced'
import {
  AtomicUnitReviewPanel,
  PlatformCapabilityReviewPanel,
  QualityReviewPanel,
} from './ReviewAdvancedPanels'
import { GovernedActionDialog } from './GovernedActionDialog'

vi.mock('@/lib/api/review-center-advanced', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/review-center-advanced')>(
    '@/lib/api/review-center-advanced'
  )
  return {
    ...actual,
    confirmCapabilityChange: vi.fn(),
    confirmGovernedAction: vi.fn(),
    getAtomicUnitDetail: vi.fn(),
    getPlatformCapabilityDetail: vi.fn(),
    getQualityLifecycleDetail: vi.fn(),
    listPlatformCapabilities: vi.fn(),
    listQualitySummarySelectors: vi.fn(),
    previewCapabilityChange: vi.fn(),
    previewGovernedAction: vi.fn(),
    searchAtomicUnits: vi.fn(),
  }
})

const quality: QualityDetail = {
  schema: 'sara.review-center.quality-detail.v1',
  capability: {
    label: 'Identity resolution',
    sourceLabel: 'Tool Broker evaluation',
    assessedAt: '2026-07-15T10:00:00.000Z',
  },
  status: { value: 'blocked', label: 'Blocked by evidence' },
  summary: 'Representative review remains incomplete.',
  coverage: { label: 'Partial coverage', reviewed: 12, expected: 30, abstained: 3 },
  dimensions: [],
  missingEvidence: [
    {
      label: 'Representative evidence',
      impact: 'This capability cannot be promoted.',
      nextAction: 'Complete independently adjudicated review.',
    },
  ],
  nextAction: 'Complete Wave 2 evidence collection.',
  artifactDownloadUrl: null,
  technical: [{ label: 'Artifact reference', value: 'artifact-hidden-in-summary' }],
}

const label = <T extends string>(value: T, humanLabel: string): HumanLabel<T> => ({
  value,
  label: humanLabel,
})

const atomic: AtomicUnitDetail = {
  schema: 'sara.review-center.atomic-unit.v1',
  reference: 'opaque-object-reference',
  object: {
    name: 'Acme',
    type: label('company', 'Company'),
    description: 'Strategic customer account',
    assertionCount: 2,
    freshness: label('current', 'Current'),
    visibility: label('tenant', 'Tenant reviewers'),
    updatedAt: '2026-07-15T10:00:00.000Z',
  },
  state: label('active', 'Active'),
  support: label('mixed', 'Mixed support'),
  freshness: label('current', 'Current'),
  assertions: [
    {
      label: label('account_status', 'Account status'),
      state: label('supported', 'Supported'),
      assertion: { text: 'Acme is an active customer.', kind: label('fact', 'Fact') },
      support: {
        state: label('supported', 'Supported'),
        confirmation: label('confirmed', 'Confirmed'),
        authority: label('crm', 'CRM authority'),
        confidence: { kind: label('probability', 'Probability'), score: 0.94 },
      },
      freshness: {
        state: label('current', 'Current'),
        observedAt: '2026-07-15T09:00:00.000Z',
        headUpdatedAt: '2026-07-15T10:00:00.000Z',
        validFrom: null,
        validUntil: null,
      },
      evidence: [
        {
          label: 'CRM account record',
          source: { name: 'Customer record', type: label('crm', 'CRM') },
          role: label('support', 'Supporting evidence'),
          observedAt: '2026-07-15T09:00:00.000Z',
          visibility: label('tenant', 'Tenant reviewers'),
          trust: label('verified', 'Verified'),
          locator: null,
        },
      ],
      contradictions: [],
      transitions: [],
      visibility: label('tenant', 'Tenant reviewers'),
      limitations: [],
      actions: [
        {
          value: 'confirm',
          label: 'Confirm assertion',
          description: 'Confirm the current assertion.',
          available: false,
          unavailableReason: 'The assertion is already confirmed.',
          targetReference: 'opaque-assertion-reference',
        },
      ],
    },
    {
      label: label('renewal_risk', 'Renewal risk'),
      state: label('contested', 'Contested'),
      assertion: {
        text: 'Acme has elevated renewal risk.',
        kind: label('assessment', 'Assessment'),
      },
      support: null,
      freshness: {
        state: label('aging', 'Aging'),
        observedAt: null,
        headUpdatedAt: '2026-07-14T10:00:00.000Z',
        validFrom: null,
        validUntil: null,
      },
      evidence: [],
      contradictions: [],
      transitions: [],
      visibility: label('tenant', 'Tenant reviewers'),
      limitations: ['Independent evidence has not been collected.'],
      actions: [],
    },
  ],
  relationCandidates: [
    {
      relation: label('managed_by', 'Managed by'),
      source: { name: 'Acme', type: label('company', 'Company') },
      target: { name: 'Sam Lee', type: label('contact', 'Contact') },
      state: label('proposed', 'Proposed'),
      support: {
        confidence: 0.82,
        source: label('email', 'Verified email'),
        policy: label('review', 'Human review required'),
      },
      freshness: { updatedAt: '2026-07-15T08:00:00.000Z', expiresAt: null },
      evidence: [],
      contradictions: [],
      transitions: [],
      visibility: label('tenant', 'Tenant reviewers'),
      limitations: [],
      actions: [
        {
          value: 'confirm',
          label: 'Accept relation',
          description: 'Accept this proposed relation.',
          available: true,
          unavailableReason: null,
          targetReference: 'opaque-relation-reference',
        },
      ],
    },
  ],
  coverage: {
    state: label('complete', 'Complete for this object'),
    returnedAssertions: 2,
    omittedCount: 0,
    nextCursor: null,
  },
  visibility: label('tenant', 'Tenant reviewers'),
  limitations: [],
  technical: [{ label: 'Object hash', value: 'hash-kept-collapsed' }],
}

const capability: CapabilityDetail = {
  schema: 'sara.review-center.capability.v1',
  reference: 'opaque-capability-reference',
  providerLabel: 'Google',
  capabilityLabel: 'Identity resolution',
  versionLabel: 'v2.4',
  stage: label('shadow', 'Shadow'),
  status: { value: 'blocked', label: 'Evidence blocked' },
  emergencyDisabled: false,
  affectedScope: 'This tenant and exact capability version only',
  scorecard: {
    summary: 'Representative scorecard is incomplete.',
    status: { value: 'partial', label: 'Partial' },
    representativeEvidence: '12 of 30 reviewed examples',
  },
  criticalFailures: [],
  fallbackImpact: 'Routes to v2.3.',
  rollbackPath: 'Restore v2.3 as preferred.',
  expiresAt: null,
  retirement: {
    lifecycle: 'active',
    available: false,
    unavailableReason: 'Zero-reader and recovery gates have not passed.',
    blockedEvidence: [],
  },
  technical: [],
}

const capabilityList = {
  schema: 'sara.review-center.capabilities.v1' as const,
  items: [
    {
      reference: capability.reference,
      providerLabel: capability.providerLabel,
      capabilityLabel: capability.capabilityLabel,
      versionLabel: capability.versionLabel,
      stage: capability.stage,
      status: capability.status,
      emergencyDisabled: capability.emergencyDisabled,
      affectedScope: capability.affectedScope,
    },
  ],
}

const capabilityPreview = {
  schema: 'sara.review-center.capability-change-preview.v1' as const,
  token: 'server-token',
  revision: 'server-revision',
  title: 'Move Identity resolution',
  changeLabel: 'Move to Canary',
  summary: 'Canary rollout affects this exact capability version.',
  affectedScope: 'This tenant and exact capability version only',
  fallbackImpact: 'Routes to v2.3.',
  rollbackPath: 'Restore v2.3.',
  expiresAt: '2026-07-15T12:00:00.000Z',
  blockedEvidence: [],
  confirmationAvailable: true,
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('advanced Review Center panels', () => {
  it('shows honest quality loading and empty states from the tenant-scoped selector endpoint', async () => {
    let resolveList!: (value: {
      schema: 'sara.review-center.quality-list.v1'
      items: []
      limitations: string[]
    }) => void
    vi.mocked(listQualitySummarySelectors).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveList = resolve
      })
    )

    render(<QualityReviewPanel tenantId="tenant-1" />)
    expect(screen.getByText('Loading quality summaries…')).toBeInTheDocument()

    resolveList({ schema: 'sara.review-center.quality-list.v1', items: [], limitations: [] })
    expect(
      await screen.findByRole('heading', { name: 'No quality evidence selected' })
    ).toBeInTheDocument()
    expect(getQualityLifecycleDetail).not.toHaveBeenCalled()
  })

  it('shows quality list errors without fabricating evidence', async () => {
    vi.mocked(listQualitySummarySelectors).mockRejectedValueOnce(
      new ReviewCenterAdvancedRequestError(
        503,
        'QUALITY_UNAVAILABLE',
        'Quality source unavailable.'
      )
    )

    render(<QualityReviewPanel tenantId="tenant-1" />)

    expect(await screen.findByText('Quality source unavailable.')).toBeInTheDocument()
    expect(screen.queryByText('Passing')).not.toBeInTheDocument()
  })

  it('shows a blocked prerequisite when the governance catalog is unavailable', async () => {
    const unavailable = new ReviewCenterAdvancedRequestError(
      409,
      'GOVERNANCE_CATALOG_UNAVAILABLE',
      'Governance catalog unavailable.'
    )
    expect(isGovernanceCatalogUnavailable(unavailable)).toBe(true)
    vi.mocked(listQualitySummarySelectors).mockRejectedValueOnce(unavailable)

    render(<QualityReviewPanel tenantId="tenant-1" />)

    expect(
      await screen.findByRole('heading', { name: 'Quality governance prerequisite unavailable' })
    ).toBeInTheDocument()
    expect(screen.getByText(/persisted Capability Graph catalog snapshot/)).toBeInTheDocument()
    expect(screen.queryByText('Passing')).not.toBeInTheDocument()
  })

  it('keeps missing quality evidence blocked and technical identity collapsed', async () => {
    vi.mocked(getQualityLifecycleDetail).mockResolvedValueOnce({
      ...quality,
      status: { value: 'pass', label: 'Passing' },
    })

    render(
      <QualityReviewPanel
        tenantId="tenant-1"
        selectors={[{ reference: 'opaque-quality-reference', label: 'Identity resolution' }]}
      />
    )

    expect(await screen.findByText('Blocked by missing evidence')).toBeInTheDocument()
    expect(screen.queryByText('Passing')).not.toBeInTheDocument()
    expect(screen.getByText('Representative evidence')).toBeInTheDocument()
    expect(screen.queryByText('artifact-hidden-in-summary')).not.toBeInTheDocument()
  })

  it('renders one object with multiple assertions and a relation while preserving unavailable actions', async () => {
    vi.mocked(searchAtomicUnits).mockResolvedValueOnce({
      schema: 'sara.review-center.atomic-units.v1',
      items: [{ reference: atomic.reference, ...atomic.object }],
      page: { nextCursor: null, limit: 25 },
      limitations: [],
    })
    vi.mocked(getAtomicUnitDetail).mockResolvedValueOnce(atomic)

    render(<AtomicUnitReviewPanel tenantId="tenant-1" />)

    fireEvent.click(await screen.findByRole('button', { name: /Acme.*2 assertions/i }))
    expect(await screen.findByText('Acme is an active customer.')).toBeInTheDocument()
    expect(screen.getByText('Acme has elevated renewal risk.')).toBeInTheDocument()
    expect(screen.getByText('Managed by')).toBeInTheDocument()
    expect(screen.getByText(/Acme to Sam Lee/)).toBeInTheDocument()
    expect(screen.queryByText('hash-kept-collapsed')).not.toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: 'Review actions' })[0])
    expect(screen.getByRole('radio', { name: /Confirm assertion/ })).toBeDisabled()
    expect(screen.getByText('The assertion is already confirmed.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Review action' })).toBeDisabled()
    expect(previewGovernedAction).not.toHaveBeenCalled()
  })

  it.each([
    {
      action: 'correct',
      label: 'Correct assertion',
      field: 'Corrected assertion',
      value: 'Acme is an expansion customer.',
    },
    {
      action: 'promote_scope',
      label: 'Promote scope',
      field: 'Proposed scope',
      value: 'Customer-success reviewers',
    },
  ])(
    'allows a permitted $action despite informational limitations',
    async ({ action, label, field, value }) => {
      const onConfirm = vi.fn(async () => undefined)
      const onPreview = vi.fn(async () => ({
        title: `${label}: Acme`,
        actionLabel: label,
        summary: 'The canonical policy permits this action.',
        affectedScope: 'Acme assertion',
        preconditions: ['Allowed by current policy'],
        blockedEvidence: [
          {
            label: 'CoreEngine boundary',
            impact: 'This action does not create a canonical business command.',
            nextAction: 'Use a separate CoreEngine command when one is needed.',
          },
        ],
        expiresAt: '2026-07-15T12:00:00.000Z',
        confirmationNoteRequired: false as const,
        confirmationAvailable: true,
      }))

      render(
        <GovernedActionDialog
          open
          title="Review Acme"
          actions={[
            {
              value: action,
              label,
              description: 'Permitted by canonical policy.',
              available: true,
              unavailableReason: null,
              targetReference: 'opaque-target-reference',
            },
          ]}
          onOpenChange={() => undefined}
          onPreview={onPreview}
          onConfirm={onConfirm}
        />
      )

      fireEvent.click(screen.getByRole('radio', { name: new RegExp(`^${label}`) }))
      fireEvent.change(screen.getByLabelText(field), { target: { value } })
      fireEvent.click(screen.getByRole('button', { name: 'Review action' }))

      expect(await screen.findByText('Informational limitations')).toBeInTheDocument()
      const confirm = screen.getByRole('button', { name: 'Confirm action' })
      expect(confirm).toBeEnabled()
      fireEvent.click(confirm)
      await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
    }
  )

  it('ignores a tap outside while text is typed or the action runs; Cancel closes only when idle', async () => {
    const onOpenChange = vi.fn()
    let failPreview: (reason: Error) => void = () => undefined
    render(
      <GovernedActionDialog
        open
        title="Review Acme"
        actions={[
          {
            value: 'correct',
            label: 'Correct assertion',
            description: 'Permitted by canonical policy.',
            available: true,
            unavailableReason: null,
            targetReference: 'opaque-target-reference',
          },
        ]}
        onOpenChange={onOpenChange}
        onPreview={() =>
          new Promise((_resolve, reject) => {
            failPreview = reject
          })
        }
        onConfirm={async () => undefined}
      />
    )
    const tapOutside = () =>
      fireEvent.pointerDown(document.querySelector('.sara-dialog__overlay') as HTMLElement)

    // Nothing typed: the tap closes, which also proves that the tap below is a real one.
    await waitFor(() => {
      tapOutside()
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })
    onOpenChange.mockClear()

    fireEvent.click(screen.getByRole('radio', { name: /^Correct assertion/ }))
    fireEvent.change(screen.getByLabelText('Corrected assertion'), {
      target: { value: 'Acme is an expansion customer.' },
    })
    tapOutside()
    expect(onOpenChange).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Review action' }))
    tapOutside()
    screen.getAllByRole('button', { name: 'Cancel' }).forEach((button) => fireEvent.click(button))
    expect(onOpenChange).not.toHaveBeenCalled()

    failPreview(new Error('Preview unavailable.'))
    expect(await screen.findByText('Preview unavailable.')).toBeInTheDocument()
    expect(screen.getByLabelText('Corrected assertion')).toHaveValue('Acme is an expansion customer.')
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' })[0])
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('keeps actual confirmation blockers disabled', async () => {
    render(
      <GovernedActionDialog
        open
        title="Review Acme"
        actions={[
          {
            value: 'correct',
            label: 'Correct assertion',
            description: 'Permitted by canonical policy.',
            available: true,
            unavailableReason: null,
            targetReference: 'opaque-target-reference',
          },
        ]}
        onOpenChange={() => undefined}
        onPreview={async () => ({
          title: 'Correct assertion: Acme',
          actionLabel: 'Correct assertion',
          summary: 'Canonical evidence is missing.',
          affectedScope: 'Acme assertion',
          preconditions: [],
          blockedEvidence: [],
          expiresAt: '2026-07-15T12:00:00.000Z',
          confirmationNoteRequired: false,
          confirmationAvailable: false,
          confirmationBlockers: ['Representative evidence is missing.'],
        })}
        onConfirm={async () => undefined}
      />
    )

    fireEvent.click(screen.getByRole('radio', { name: /^Correct assertion/ }))
    fireEvent.change(screen.getByLabelText('Corrected assertion'), {
      target: { value: 'Acme is an expansion customer.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Review action' }))

    expect(await screen.findByText('Confirmation unavailable')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm action' })).toBeDisabled()
  })

  it('refreshes capability state and reports a compare-and-swap conflict', async () => {
    vi.mocked(listPlatformCapabilities).mockResolvedValue(capabilityList)
    vi.mocked(getPlatformCapabilityDetail).mockResolvedValue(capability)
    vi.mocked(previewCapabilityChange).mockResolvedValueOnce(capabilityPreview)
    vi.mocked(confirmCapabilityChange).mockRejectedValueOnce(
      new ReviewCenterAdvancedRequestError(409, 'STALE_REVISION', 'Stale revision.')
    )

    render(<PlatformCapabilityReviewPanel tenantId="tenant-1" />)
    await reviewCanaryChange('Conflict test reason')

    expect(
      await screen.findByText(/capability state changed after this preview/i)
    ).toBeInTheDocument()
    await waitFor(() => expect(listPlatformCapabilities).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(getPlatformCapabilityDetail).toHaveBeenCalledTimes(2))
  })

  it('offers fallback restore instead of retirement for a logically retired fallback', async () => {
    vi.mocked(listPlatformCapabilities).mockResolvedValue(capabilityList)
    vi.mocked(getPlatformCapabilityDetail).mockResolvedValue({
      ...capability,
      retirement: {
        ...capability.retirement,
        lifecycle: 'logically_retired',
        available: false,
        unavailableReason: 'The fallback is already logically retired.',
      },
    })

    render(<PlatformCapabilityReviewPanel tenantId="tenant-1" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Review capability change' }))
    expect(screen.getByRole('radio', { name: /Restore legacy fallback/ })).toBeEnabled()
    expect(screen.queryByRole('radio', { name: /Retire legacy fallback/ })).not.toBeInTheDocument()
  })

  it('offers only the dedicated emergency restore path for rollout while disabled', async () => {
    vi.mocked(listPlatformCapabilities).mockResolvedValue(capabilityList)
    vi.mocked(getPlatformCapabilityDetail).mockResolvedValue({
      ...capability,
      stage: label('disabled', 'Disabled'),
      emergencyDisabled: true,
    })

    render(<PlatformCapabilityReviewPanel tenantId="tenant-1" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Review capability change' }))
    expect(screen.getByRole('radio', { name: /Restore emergency disablement/ })).toBeEnabled()
    expect(screen.queryByRole('radio', { name: /Move to / })).not.toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: /^Emergency disable$/ })).not.toBeInTheDocument()
  })

  it('refreshes exact capability list and detail after a successful confirmation', async () => {
    vi.mocked(listPlatformCapabilities).mockResolvedValue(capabilityList)
    vi.mocked(getPlatformCapabilityDetail).mockResolvedValue(capability)
    vi.mocked(previewCapabilityChange).mockResolvedValueOnce(capabilityPreview)
    vi.mocked(confirmCapabilityChange).mockResolvedValueOnce(undefined)

    render(<PlatformCapabilityReviewPanel tenantId="tenant-1" />)
    await reviewCanaryChange('Representative canary evidence reviewed.')

    expect(await screen.findByText(/capability change was confirmed/i)).toBeInTheDocument()
    expect(previewCapabilityChange).toHaveBeenCalledWith(
      capability.reference,
      { kind: 'stage_change', targetStage: 'canary' },
      'tenant-1'
    )
    expect(confirmCapabilityChange).toHaveBeenCalledWith(
      'server-token',
      'server-revision',
      'Representative canary evidence reviewed.',
      'tenant-1'
    )
    await waitFor(() => expect(listPlatformCapabilities).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(getPlatformCapabilityDetail).toHaveBeenCalledTimes(2))
  })
})

async function reviewCanaryChange(reason: string) {
  fireEvent.click(await screen.findByRole('button', { name: 'Review capability change' }))
  expect(
    screen.queryByRole('radio', { name: /Evaluation|Retired|Move to Disabled/ })
  ).not.toBeInTheDocument()
  expect(screen.getByRole('radio', { name: /Retire legacy fallback/ })).toBeDisabled()
  fireEvent.click(screen.getByRole('radio', { name: /Move to Canary/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Review action' }))
  expect(
    await screen.findByText('Canary rollout affects this exact capability version.')
  ).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: reason } })
  fireEvent.click(screen.getByRole('button', { name: 'Confirm action' }))
}

function render(ui: ReactElement) {
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={{ settings: enSettings }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}
