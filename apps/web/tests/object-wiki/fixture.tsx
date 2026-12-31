import { createRoot } from 'react-dom/client'
import { NextIntlClientProvider } from 'next-intl'
import '../../src/app/globals.css'
// The colour roles (--card, --background, --muted, …) live in the design-system token layer,
// which the root layout imports after globals.css. Without it the fixture would render an
// unpainted page and prove nothing about the theme.
import '../../src/design-system/tokens/index.css'
import knowledgeMessages from '../../messages/en/knowledge.json'
import { ObjectWikiBoundary } from '../../src/components/knowledge/ObjectWikiBoundary'
import { ObjectWikiPanel } from '../../src/components/knowledge/ObjectWikiPanel'
import { ObjectWikiApiError } from '../../src/lib/api/object-wiki'
import type { WikiChangeReport } from '@sara/contracts'
import {
  objectWikiActionsDisabledPageFixture,
  objectWikiDeterministicPageFixture,
  objectWikiEmptyPageFixture,
  objectWikiPageFixture,
} from '../../src/components/knowledge/object-wiki-preview-fixture'

type FixtureState =
  | 'loading'
  | 'current'
  | 'deterministic'
  | 'actions-disabled'
  | 'disabled'
  | 'error'
  | 'forbidden'
  | 'empty'
  | 'applied'
  | 'conflict'

const currentPage = objectWikiPageFixture()

const changeReport: WikiChangeReport = {
  schema: 'sara.object-wiki-change-report.v1',
  revision_id: '20000000-0000-4000-8000-000000000001',
  action: 'confirm',
  unit_id: '10000000-0000-4000-8000-000000000001',
  before: {
    support_state: 'supported',
    confirmation_state: 'unreviewed',
    exposure_state: 'active',
    head_version: 3,
  },
  after: {
    support_state: 'supported',
    confirmation_state: 'user_confirmed',
    exposure_state: 'active',
    head_version: 4,
    superseding_unit_id: null,
  },
  governed_action_id: '20000000-0000-4000-8000-000000000002',
  operation_id: '20000000-0000-4000-8000-000000000003',
  projection_regeneration: 'queued_in_background',
  exact_retry: false,
}

/** Drives the real boundary state machine, so Confirm exercises the client path end to end. */
function InteractiveBoundary({ conflict }: { conflict: boolean }) {
  return (
    <ObjectWikiBoundary
      enabled
      objectType="contact"
      objectId="10000000-0000-4000-8000-000000000011"
      displayName="Nora Sonntag"
      legacyFallback={null}
      loadPage={() => Promise.resolve(currentPage)}
      submitAction={() =>
        conflict
          ? Promise.reject(
              new ObjectWikiApiError(
                'This page changed while you were editing it.',
                'WIKI_STALE_HEAD',
                409,
                'conflict',
                { projection_id: currentPage.projection!.projection_id, head_version: 8 }
              )
            )
          : Promise.resolve(changeReport)
      }
    />
  )
}

function Fixture() {
  const state =
    (new URLSearchParams(window.location.search).get('state') as FixtureState | null) || 'current'

  return (
    <NextIntlClientProvider
      locale="en"
      timeZone="Europe/Vienna"
      messages={{ knowledge: knowledgeMessages }}
    >
      <main data-fixture-state={state} className="min-h-screen bg-background p-4">
        <div className="mx-auto w-full min-w-0 max-w-[1120px]">
          {state === 'loading' ? (
            <ObjectWikiPanel mode="loading" displayName="Nora Sonntag" />
          ) : null}
          {state === 'current' ? (
            <ObjectWikiPanel mode="ready" page={currentPage} onItemAction={() => undefined} />
          ) : null}
          {state === 'deterministic' ? (
            <ObjectWikiPanel
              mode="ready"
              page={objectWikiDeterministicPageFixture()}
              onItemAction={() => undefined}
            />
          ) : null}
          {state === 'actions-disabled' ? (
            <ObjectWikiPanel
              mode="ready"
              page={objectWikiActionsDisabledPageFixture()}
              onItemAction={() => undefined}
            />
          ) : null}
          {state === 'empty' ? (
            <ObjectWikiPanel
              mode="ready"
              page={objectWikiEmptyPageFixture()}
              onItemAction={() => undefined}
            />
          ) : null}
          {state === 'disabled' ? (
            <ObjectWikiPanel
              mode="disabled"
              displayName="Nora Sonntag"
              message="The wiki is not enabled for this workspace."
              reason="WIKI_ROLLOUT_DENIED"
            />
          ) : null}
          {state === 'error' ? (
            <ObjectWikiPanel
              mode="error"
              displayName="Nora Sonntag"
              message="The page could not be read."
              reason="WIKI_READ_FAILED"
              onRetry={() => undefined}
            />
          ) : null}
          {state === 'forbidden' ? (
            <ObjectWikiPanel mode="forbidden" displayName="Nora Sonntag" />
          ) : null}
          {state === 'applied' ? <InteractiveBoundary conflict={false} /> : null}
          {state === 'conflict' ? <InteractiveBoundary conflict /> : null}
        </div>
      </main>
    </NextIntlClientProvider>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
