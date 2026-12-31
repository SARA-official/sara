'use client'

import Link from 'next/link'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import type { ObjectWikiPage, WikiItem, WikiSourceCitation } from '@sara/contracts'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import {
  ObjectWikiApiError,
  getObjectWikiPage,
  type GetObjectWikiPageInput,
} from '@/lib/api/object-wiki'
import { contactsV2Keys } from '@/lib/queries/contacts'
import { EvidencePeek } from '../../shared/EvidencePeek'
import { CountValue, DetailCard, LoadingRows, TextAction } from '../DetailBlocks'
import { Button, StateNotice } from '@/design-system'
import styles from '../detail.module.css'
import local from './relationships.module.css'

/** The dossier sections about the people around a contact, in the dossier's own order. */
const PEOPLE_SECTIONS = ['relationships', 'environment'] as const
const FIRST_SHOWN = 5

export type DossierPageLoader = (input: GetObjectWikiPageInput) => Promise<ObjectWikiPage>

/**
 * What SARA's dossier says about the people around this contact — SARA's reading of the
 * communication, kept apart from the recorded relationships so neither is mistaken for the other.
 * Core's stored dossier read never generates; this block only renders what it returns.
 */
export function PeopleInDossier({
  read,
  contactId,
  dossierHref,
  loadPage = getObjectWikiPage,
}: {
  read: ContactsV2DetailRead
  contactId: string
  dossierHref: string
  loadPage?: DossierPageLoader
}) {
  const tr = useTranslations('crm.contactsV2.detail3.relationships')
  const td = useTranslations('crm.contactsV2.dossier')
  const language = useLocale() === 'de' ? 'de' : 'en'
  const [expanded, setExpanded] = useState(false)
  const [peek, setPeek] = useState<{ source: WikiSourceCitation; itemKey: string } | null>(null)
  const query = useQuery({
    queryKey: [...contactsV2Keys.scope(read), 'relations', 'dossier-people', contactId, language],
    queryFn: () => loadPage({ objectType: 'contact', objectId: contactId, language }),
    staleTime: 30_000,
    retry: false,
  })

  const page =
    query.data?.subject.object_id.toLowerCase() === contactId.toLowerCase() ? query.data : null
  const items: WikiItem[] = page
    ? PEOPLE_SECTIONS.flatMap(
        (key) => page.sections.find((section) => section.key === key)?.items ?? []
      )
    : []
  const complete = Boolean(page?.coverage.complete)
  const aboutOthers = page?.sections.some(
    (section) => section.key === 'environment' && section.items.length > 0
  )

  // The dossier numbers its sources once per page; reuse that numbering so "#3" means the same
  // source here and in "What SARA knows".
  const ordinals = new Map<string, number>()
  for (const entry of page?.contact_presentation?.source_register.entries ?? [])
    ordinals.set(entry.source_ref, entry.ordinal)
  const ordinalOf = (ref: string) => {
    if (!ordinals.has(ref)) ordinals.set(ref, ordinals.size + 1)
    return ordinals.get(ref)!
  }

  const shown = expanded ? items : items.slice(0, FIRST_SHOWN)
  const error = query.error
  let body
  if (query.isPending) {
    body = <LoadingRows label={td('loading')} />
  } else if (query.data && !page) {
    // Core answered for another subject; showing it here would put someone else's dossier on
    // this contact.
    body = <p className={styles.muted}>{tr('dossierWrongSubject')}</p>
  } else if (error || !page) {
    const kind = error instanceof ObjectWikiApiError ? error.kind : null
    body =
      kind === 'forbidden' ? (
        <p className={styles.muted}>{td('forbidden')}</p>
      ) : kind === 'disabled' ? (
        <p className={styles.muted}>{td('disabled')}</p>
      ) : (
        <StateNotice
          kind="error"
          message={td('error')}
          action={{ label: td('retry'), onAction: () => void query.refetch() }}
        />
      )
  } else if (!items.length) {
    body = (
      <p className={styles.muted}>
        {!page.projection
          ? tr('dossierNoPage')
          : complete
            ? tr('dossierNone')
            : tr('dossierNonePartial')}
      </p>
    )
  } else {
    body = (
      <>
        {complete ? null : <p className={local.sectionNote}>{td('incomplete')}</p>}
        {aboutOthers ? <p className={local.sectionNote}>{td('environmentCaveat')}</p> : null}
        <ul className={styles.rows}>
          {shown.map((item) => (
            <li key={item.item_key} className={styles.statement}>
              <span
                className={styles.dot}
                data-tone={
                  item.contested || item.support_state === 'contradicted' ? 'conflict' : undefined
                }
                aria-hidden
              />
              <p className={local.statementText}>{item.statement}</p>
              {item.sources.length ? (
                <span className={styles.statementMeta}>
                  {item.sources.map((source) => {
                    const ordinal = ordinalOf(source.source_ref)
                    return (
                      <Button
                        key={source.source_ref}
                        variant="neutral"
                        size="3xs"
                        shape="pill"
                        title={source.label}
                        aria-label={tr('sourceChip', { ordinal, label: source.label })}
                        aria-pressed={
                          peek?.itemKey === item.item_key &&
                          peek.source.source_ref === source.source_ref
                        }
                        onClick={() =>
                          setPeek((current) =>
                            current?.itemKey === item.item_key &&
                            current.source.source_ref === source.source_ref
                              ? null
                              : { source, itemKey: item.item_key }
                          )
                        }
                      >
                        #{ordinal}
                      </Button>
                    )
                  })}
                </span>
              ) : (
                <span className={styles.statementMeta}>{td('sourceUnknown')}</span>
              )}
            </li>
          ))}
        </ul>
        {items.length > FIRST_SHOWN ? (
          <TextAction
            className={local.more}
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? tr('showFewer') : tr('showAll', { count: items.length })}
          </TextAction>
        ) : null}
        {peek ? (
          <div className={local.peek}>
            <EvidencePeek
              source={peek.source}
              itemKey={peek.itemKey}
              projectionId={page.projection?.projection_id ?? null}
              objectId={contactId}
              language={language}
              onClose={() => setPeek(null)}
            />
          </div>
        ) : null}
      </>
    )
  }

  const count =
    page && items.length
      ? ({ value: items.length, relation: complete ? 'exact' : 'lower_bound' } as const)
      : null

  return (
    <DetailCard title={tr('dossierTitle')} count={count ? <CountValue count={count} /> : null}>
      <div data-feature-id="contacts.relationships.dossier">{body}</div>
      <TextAction asChild trailingIcon="navigation.forward" className={local.more}>
        <Link href={dossierHref}>{tr('openDossier')}</Link>
      </TextAction>
    </DetailCard>
  )
}
