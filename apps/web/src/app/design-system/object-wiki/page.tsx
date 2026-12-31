'use client'

/**
 * Object wiki catalogue entry — /design-system/object-wiki.
 *
 * Direct-URL-only, like the rest of /design-system: no auth boundary, no navigation entry, no
 * customer data, no network request. Every state the panel can reach is rendered from the shared
 * preview fixture, so the states stay reviewable without a backend.
 *
 * The section headings below are internal catalogue chrome in English, matching the rest of the
 * preview route; the panel itself renders through the real `knowledge` message catalogue.
 */

import type { ReactNode } from 'react'
import { ObjectWikiPanel } from '@/components/knowledge/ObjectWikiPanel'
import {
  objectWikiActionsDisabledPageFixture,
  objectWikiDeterministicPageFixture,
  objectWikiDisclosingPageFixture,
  objectWikiEmptyPageFixture,
  objectWikiPageFixture,
  objectWikiRegeneratingPageFixture,
  objectWikiStalePageFixture,
} from '@/components/knowledge/object-wiki-preview-fixture'

const currentPage = objectWikiPageFixture()
const firstItemKey =
  currentPage.sections.flatMap((section) => section.items)[0]?.item_key ?? 'unknown'

function Entry({ name, note, children }: { name: string; note: string; children: ReactNode }) {
  return (
    <section className="min-w-0 space-y-2" data-catalogue-entry={name}>
      <div>
        <h2 className="text-sm font-semibold text-foreground">{name}</h2>
        <p className="text-xs text-muted-foreground">{note}</p>
      </div>
      {children}
    </section>
  )
}

export default function ObjectWikiCataloguePage() {
  return (
    <main className="mx-auto min-w-0 max-w-[1120px] space-y-8 p-4 sm:p-6">
      <header className="space-y-1">
        <h1 className="text-lg font-semibold text-foreground">Object wiki panel</h1>
        <p className="text-sm text-muted-foreground">
          Every state of the panel mounted on a contact and on an initiative. Status chrome is bound
          to machine state, never to the model&rsquo;s prose.
        </p>
      </header>

      <Entry name="Loading" note="The read is in flight; the heading is already correct.">
        <ObjectWikiPanel mode="loading" displayName="Nora Sonntag" />
      </Entry>

      <Entry
        name="Current"
        note="Generated page with a summary, a contested item, an item rendered verbatim, and empty sections that say so."
      >
        <ObjectWikiPanel mode="ready" page={currentPage} onItemAction={() => undefined} />
      </Entry>

      <Entry
        name="Disclosed cuts"
        note="A bounded view with a paged rest, omissions named by unit id, and units the summary does not speak for. Every one of these is a payload field the panel used to drop."
      >
        <ObjectWikiPanel
          mode="ready"
          page={objectWikiDisclosingPageFixture()}
          onItemAction={() => undefined}
        />
      </Entry>

      <Entry
        name="Regenerating"
        note="The previous rendering, served instantly while a background job rewrites it. Item actions are blocked because the fence would reject them."
      >
        <ObjectWikiPanel
          mode="ready"
          page={objectWikiRegeneratingPageFixture()}
          onItemAction={() => undefined}
        />
      </Entry>

      <Entry
        name="Stale, last rewrite failed"
        note="Behind its units and nothing is rewriting it, because the last background job failed. The page names the failure instead of just looking old."
      >
        <ObjectWikiPanel
          mode="ready"
          page={objectWikiStalePageFixture()}
          onItemAction={() => undefined}
        />
      </Entry>

      <Entry
        name="Deterministic"
        note="The assistant workload is off. The page is complete, it is just not summarised."
      >
        <ObjectWikiPanel
          mode="ready"
          page={objectWikiDeterministicPageFixture()}
          onItemAction={() => undefined}
        />
      </Entry>

      <Entry
        name="Actions off, with the reason"
        note="The page is served, but the rollout decision for editing is missing and the tooltip says so."
      >
        <ObjectWikiPanel
          mode="ready"
          page={objectWikiActionsDisabledPageFixture()}
          onItemAction={() => undefined}
        />
      </Entry>

      <Entry name="Action in flight" note="One item is saving; its controls are inert meanwhile.">
        <ObjectWikiPanel
          mode="ready"
          page={currentPage}
          itemActionStates={{ [firstItemKey]: { phase: 'in_flight', action: 'confirm' } }}
          onItemAction={() => undefined}
        />
      </Entry>

      <Entry name="Action applied" note="Accepted; the page is rewritten on the next read.">
        <ObjectWikiPanel
          mode="ready"
          page={currentPage}
          itemActionStates={{ [firstItemKey]: { phase: 'applied', action: 'confirm' } }}
          onItemAction={() => undefined}
        />
      </Entry>

      <Entry
        name="Action conflict"
        note="409 from the base fence: the page changed under the edit."
      >
        <ObjectWikiPanel
          mode="ready"
          page={currentPage}
          itemActionStates={{ [firstItemKey]: { phase: 'conflict', action: 'confirm' } }}
          onItemAction={() => undefined}
          onReload={() => undefined}
        />
      </Entry>

      <Entry name="Empty" note="All nine sections present, all empty, and the page says why.">
        <ObjectWikiPanel
          mode="ready"
          page={objectWikiEmptyPageFixture()}
          onItemAction={() => undefined}
        />
      </Entry>

      <Entry name="Disabled" note="The route refused with a reason, carried verbatim.">
        <ObjectWikiPanel
          mode="disabled"
          displayName="Nora Sonntag"
          message="The wiki is not enabled for this workspace."
          reason="WIKI_ROLLOUT_DENIED"
        />
      </Entry>

      <Entry name="Error" note="The read failed. The reason is shown, never an empty page.">
        <ObjectWikiPanel
          mode="error"
          displayName="Nora Sonntag"
          message="The page could not be read."
          reason="WIKI_READ_FAILED"
          onRetry={() => undefined}
        />
      </Entry>

      <Entry name="Forbidden" note="No access, and no action offered (UI-003).">
        <ObjectWikiPanel mode="forbidden" displayName="Nora Sonntag" />
      </Entry>
    </main>
  )
}
