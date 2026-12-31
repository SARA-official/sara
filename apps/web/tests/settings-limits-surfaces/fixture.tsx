import { NextIntlClientProvider } from 'next-intl'
import { createRoot } from 'react-dom/client'

import settings from '../../messages/en/settings.json'

import '../../src/assets/fonts/fonts.css'
import '../../src/app/globals.css'
import '../../src/design-system/tokens/index.css'
import { PlatformUploadLimitsCard } from '../../src/components/admin/PlatformUploadLimitsCard'
import { EffectiveUploadLimitsCard } from '../../src/components/settings/upload-limits/EffectiveUploadLimitsCard'
import { UploadQuotaUsageCard } from '../../src/components/settings/upload-limits/UploadQuotaUsageCard'
import { AIUsageAccountingPanel } from '../../src/components/usage/AIUsageAccountingPanel'
import { AIUsageAccountingRequestError } from '../../src/lib/api/ai-usage-accounting'
import {
  FILTERS,
  TENANT_ID,
  unknownUsageReport,
  UPLOAD_POLICY,
  UPLOAD_USAGE,
  usageReport,
} from './data'

type FixtureState = 'tenant' | 'platform' | 'unknown' | 'denied' | 'deliberate-overflow'

const loadTenantReport = async (_scope: 'tenant' | 'platform', filters: typeof FILTERS) => {
  document.body.dataset.lastReportFilters = JSON.stringify(filters)
  return usageReport('tenant')
}

const downloadReport = async (_scope: 'tenant' | 'platform', filters: typeof FILTERS) => {
  document.body.dataset.lastExportFilters = JSON.stringify(filters)
}

const denyReport = async (): Promise<never> => {
  throw new AIUsageAccountingRequestError(403, 'WORKSPACE_CAPABILITY_REQUIRED', 'denied')
}

function TenantSurface() {
  return (
    <>
      <header>
        <h1 className="text-3xl font-semibold tracking-tight">Workspace</h1>
      </header>
      <section className="grid gap-4 lg:grid-cols-2" aria-label="Workspace upload limits and usage">
        <EffectiveUploadLimitsCard initialPolicy={UPLOAD_POLICY} />
        <UploadQuotaUsageCard initialUsage={UPLOAD_USAGE} />
      </section>
      <AIUsageAccountingPanel
        scope="tenant"
        initialFilters={FILTERS}
        initialReport={usageReport('tenant')}
        loadReport={loadTenantReport}
        downloadReport={downloadReport}
      />
    </>
  )
}

function PlatformSurface() {
  return (
    <>
      <header>
        <h1 className="text-3xl font-semibold tracking-tight">Limits and usage policy</h1>
      </header>
      <PlatformUploadLimitsCard initialPolicy={UPLOAD_POLICY} />
      <AIUsageAccountingPanel
        scope="platform"
        tenantId={TENANT_ID}
        initialFilters={FILTERS}
        initialReport={usageReport('platform')}
        autoLoad={false}
        downloadReport={downloadReport}
      />
    </>
  )
}

function Fixture() {
  const requested = new URLSearchParams(window.location.search).get('state')
  const state: FixtureState =
    requested &&
    ['tenant', 'platform', 'unknown', 'denied', 'deliberate-overflow'].includes(requested)
      ? (requested as FixtureState)
      : 'tenant'

  return (
    <main
      data-fixture-state={state}
      data-testid="fixture-root"
      className="min-h-screen bg-background px-4 py-6"
    >
      <div data-testid="surface-root" className="mx-auto w-full max-w-6xl space-y-8">
        {state === 'tenant' ? <TenantSurface /> : null}
        {state === 'platform' ? <PlatformSurface /> : null}
        {state === 'unknown' ? (
          <AIUsageAccountingPanel
            scope="tenant"
            initialFilters={FILTERS}
            initialReport={unknownUsageReport()}
            autoLoad={false}
          />
        ) : null}
        {state === 'denied' ? (
          <AIUsageAccountingPanel scope="tenant" initialFilters={FILTERS} loadReport={denyReport} />
        ) : null}
        {state === 'deliberate-overflow' ? (
          <div data-seeded-overflow="true" style={{ width: 'calc(100vw + 80px)', height: 40 }}>
            Positive control
          </div>
        ) : null}
      </div>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(
  <NextIntlClientProvider locale="en" messages={{ settings }} timeZone="UTC">
    <Fixture />
  </NextIntlClientProvider>
)
