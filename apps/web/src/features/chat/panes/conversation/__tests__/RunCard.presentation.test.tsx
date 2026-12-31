import { readFileSync } from 'node:fs'
import path from 'node:path'

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { EvidenceResearchRunDetail } from '@/lib/chat-queries'

import type { ChatSourceView } from '../../../model/read-model'
import type { ChatRunCardView } from '../view-models'
import { RunCard } from '../RunCard'

const mocks = vi.hoisted(() => ({
  identity: { actorId: 'viewer-a', tenantId: 'tenant-a' },
  query: { data: null as EvidenceResearchRunDetail | null },
  cancel: { data: null, isPending: false, mutate: vi.fn() },
  finish: { data: null, isPending: false, mutate: vi.fn() },
  provideInput: { data: null, isPending: false, mutate: vi.fn() },
  exportRun: { data: null, isPending: false, mutate: vi.fn() },
}))

vi.mock('../../../data/evidence-research', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../data/evidence-research')>()
  return {
    ...actual,
    useEvidenceResearchRun: () => mocks.query,
    useCancelEvidenceResearchRun: () => mocks.cancel,
    useFinishEvidenceResearchRun: () => mocks.finish,
    useProvideEvidenceResearchInput: () => mocks.provideInput,
    useEvidenceResearchExport: () => mocks.exportRun,
  }
})

vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: { id: mocks.identity.actorId } }),
}))

vi.mock('@/lib/chat-queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chat-queries')>()
  return {
    ...actual,
    useCurrentChatTenantId: () => ({
      data: mocks.identity.tenantId,
      isSuccess: true,
      isFetching: false,
    }),
  }
})

const catalogues = Object.fromEntries(
  ['en', 'de'].map((locale) => [
    locale,
    {
      chat: JSON.parse(
        readFileSync(path.resolve(process.cwd(), `messages/${locale}/chat.json`), 'utf8')
      ),
      status: JSON.parse(
        readFileSync(path.resolve(process.cwd(), `messages/${locale}/status.json`), 'utf8')
      ),
    },
  ])
) as Record<'en' | 'de', Record<string, unknown>>

const RUN_ID = '018f622c-d5df-7c7d-a311-7323275b06b4'

function runView(overrides: Partial<ChatRunCardView> = {}): ChatRunCardView {
  return {
    runId: RUN_ID,
    statusKey: 'running',
    progressPercent: 36,
    sourceCount: 1,
    gapCount: null,
    coverageStatus: 'pending',
    ...overrides,
  }
}

function runDetail(overrides: Partial<EvidenceResearchRunDetail> = {}): EvidenceResearchRunDetail {
  return {
    id: RUN_ID,
    tenant_id: mocks.identity.tenantId,
    user_id: mocks.identity.actorId,
    thread_id: 'thread-a',
    handoff_message_id: 'handoff-a',
    final_message_id: null,
    status: 'running',
    status_message: null,
    control_version: 1,
    coverage_status: 'pending',
    sources: [],
    ...overrides,
  } as EvidenceResearchRunDetail
}

function renderCard(
  options: {
    locale?: 'en' | 'de'
    run?: ChatRunCardView
    onOpenRun?: ((runId: string) => void) | null
    onOpenSource?: ((source: ChatSourceView) => void) | null
  } = {}
) {
  const locale = options.locale ?? 'en'
  return render(
    <NextIntlClientProvider locale={locale} messages={catalogues[locale]} timeZone="Europe/Vienna">
      <RunCard
        run={options.run ?? runView()}
        body={<span>{locale === 'de' ? 'Recherche läuft' : 'Research is running'}</span>}
        onOpenRun={options.onOpenRun ?? null}
        onOpenSource={options.onOpenSource ?? null}
      />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  window.localStorage.clear()
  mocks.identity = { actorId: 'viewer-a', tenantId: 'tenant-a' }
  mocks.query = { data: runDetail() }
  mocks.cancel = { data: null, isPending: false, mutate: vi.fn() }
  mocks.finish = { data: null, isPending: false, mutate: vi.fn() }
  mocks.provideInput = { data: null, isPending: false, mutate: vi.fn() }
  mocks.exportRun = { data: null, isPending: false, mutate: vi.fn() }
})

afterEach(cleanup)

describe('RunCard presentation', () => {
  it.each(['running', 'completed_with_warnings'] as const)(
    'shows canonical research counters outside collapsed details when %s, keeping null distinct from zero',
    async (status) => {
      mocks.query.data = runDetail({
        status,
        source_review: {
          threads: { discovered: 400, reviewed: 320, pending: 79, unavailable: 1 },
          mails: { discovered: null, reviewed: 0, pending: null, unavailable: 0 },
          attachments: { discovered: 8, reviewed: 5, pending: 2, unavailable: 1 },
          total_scope_known: null,
        },
      })
      renderCard({ locale: 'de' })
      const progress = await screen.findByRole('region', { name: 'Recherchefortschritt' })
      expect(progress).toBeVisible()
      expect(progress.closest('details')).toBeNull()
      expect(within(progress).getByText('Verläufe: 400 erfasst · 320 geprüft · 79 noch nicht geprüft · 1 nicht verfügbar')).toBeVisible()
      expect(within(progress).getByText('Mails: unbekannt erfasst · 0 geprüft · unbekannt noch nicht geprüft · 0 nicht verfügbar')).toBeVisible()
      expect(within(progress).getByText('Anhänge: 8 erfasst · 5 geprüft · 2 noch nicht geprüft · 1 nicht verfügbar')).toBeVisible()
      expect(within(progress).getByText('Gesamtzahl unbekannt')).toBeVisible()
    }
  )

  it('shows known totals without deriving a total and hides counters from a different tenant', async () => {
    const bucket = { discovered: 3, reviewed: 2, pending: 1, unavailable: 0 }
    mocks.query.data = runDetail({ source_review: {
      threads: bucket, mails: bucket, attachments: bucket, total_scope_known: true,
    } })
    const rendered = renderCard({ locale: 'de' })
    expect(await screen.findByText('Gesamtzahl bekannt')).toBeVisible()
    mocks.query.data = { ...mocks.query.data, tenant_id: 'another-tenant' }
    rendered.unmount()
    renderCard({ locale: 'de' })
    expect(screen.queryByRole('region', { name: 'Recherchefortschritt' })).not.toBeInTheDocument()
  })

  it.each([
    ['en', 'Research is running', 'Cancel', 'Details'],
    ['de', 'Recherche läuft', 'Abbrechen', 'Details'],
  ] as const)(
    'keeps a running run compact in %s while preserving its direct cancel action',
    async (locale, body, cancel, detailsLabel) => {
      renderCard({ locale })

      const card = await screen.findByRole('region', {
        name: locale === 'de' ? 'Lauf' : 'Run',
      })
      expect(within(card).getByText(body)).toBeVisible()
      expect(within(card).getByRole('button', { name: cancel })).toBeVisible()

      const technical = within(card).getByText(detailsLabel).closest('details')
      expect(technical).not.toBeNull()
      expect(technical).not.toHaveAttribute('open')

      fireEvent.click(within(card).getByRole('button', { name: cancel }))
      expect(mocks.cancel.mutate).toHaveBeenCalledWith(
        { runId: RUN_ID },
        expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) })
      )
    }
  )

  it('keeps a completed source fold closed and opens the selected canonical source directly', async () => {
    mocks.query.data = runDetail({
      status: 'completed',
      coverage_status: 'complete',
      completed_at: '2026-10-20T08:00:00.000Z',
      question: 'Which agreement applies?',
      report_available: true,
      sources: [
        {
          ref: 'email_message:source-1',
          kind: 'evidence_ref',
          source_kind: 'email_message',
          title: 'Framework agreement',
          occurred_at: '2026-10-19T10:00:00.000Z',
          sender: 'sender@example.test',
          recipients: [],
          parent_ref: null,
        },
      ],
      interim_result: {
        schema: 'sara.evidence-research.interim.v2',
        coverage_goal: 'sufficient',
        coverage_status: 'complete',
        counts: { candidates: 1, findings: 1, source_counts: {} },
        findings: [
          {
            finding_key: 'finding-1',
            finding_kind: 'fact',
            claim_status: 'supported',
            summary: 'The framework agreement applies.',
            source_refs: ['email_message:source-1'],
          },
        ],
        finding_count_omitted: 0,
        limitations: [],
      },
    } as Partial<EvidenceResearchRunDetail>)
    const onOpenRun = vi.fn()
    const onOpenSource = vi.fn()
    renderCard({
      run: runView({ statusKey: 'completed', progressPercent: 100 }),
      onOpenRun,
      onOpenSource,
    })

    const sourceSummary = await screen.findByText('Sources (1)')
    const resultFold = sourceSummary.closest<HTMLDetailsElement>('[data-research-sources]')
    expect(resultFold).not.toBeNull()
    expect(resultFold).not.toHaveAttribute('open')
    expect(sourceSummary).toBeVisible()

    fireEvent.click(sourceSummary)
    fireEvent.click(within(resultFold!).getByRole('button', { name: 'See source 1' }))

    expect(onOpenSource).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'email_message:source-1', title: 'Framework agreement' })
    )
    expect(onOpenRun).toHaveBeenCalledWith(RUN_ID)
  })

  it('stores × locally for the viewer, tenant and run without issuing an API mutation', async () => {
    const first = renderCard()
    const dismiss = await screen.findByRole('button', { name: 'Hide research' })
    fireEvent.click(dismiss)

    await waitFor(() => expect(screen.queryByRole('region', { name: 'Run' })).toBeNull())
    expect(mocks.cancel.mutate).not.toHaveBeenCalled()
    expect(mocks.finish.mutate).not.toHaveBeenCalled()
    expect(mocks.provideInput.mutate).not.toHaveBeenCalled()

    first.unmount()
    renderCard()
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Run' })).toBeNull())

    cleanup()
    mocks.identity = { actorId: 'viewer-b', tenantId: 'tenant-a' }
    mocks.query = { data: runDetail({ user_id: 'viewer-b' }) }
    renderCard()
    expect(await screen.findByRole('region', { name: 'Run' })).toBeVisible()
  })
})
