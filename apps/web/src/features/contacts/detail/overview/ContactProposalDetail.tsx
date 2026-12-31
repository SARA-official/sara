'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import type { ContactsV2OverviewRead } from '@/lib/api/contacts'
import { acceptProposal, getProposalById, rejectProposal, type Proposal } from '@/lib/api/proposals'
import { LoadingRows, TextAction } from '../DetailBlocks'
import { Button, Field, Input, StateNotice } from '@/design-system'
import styles from '../detail.module.css'
import local from './overview.module.css'

type ReadyItem = NonNullable<ContactsV2OverviewRead['data']>['ready_items'][number]

interface Props {
  item: ReadyItem
  contactId: string
  tenantId: string
  onClose: () => void
  onChanged: () => void
}

/** Proposal identity is resolved by the canonical proposal API, never from preview prose. */
export function ContactProposalDetail({ item, contactId, tenantId, onClose, onChanged }: Props) {
  const t = useTranslations('crm.contactsV2.overview')
  const proposalId =
    item.proposal_id && item.id === `proposal:${item.proposal_id}` ? item.proposal_id : null
  const [proposal, setProposal] = useState<Proposal | null>(null)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error' | 'unavailable' | 'saving'>(
    'loading'
  )
  const [retry, setRetry] = useState(0)
  const [reason, setReason] = useState('')
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    setProposal(null)
    setMessage(null)
    setPhase('loading')
    if (!proposalId) {
      setPhase('unavailable')
      return () => {
        active = false
      }
    }
    void getProposalById(proposalId)
      .then((result) => {
        if (!active) return
        if (
          result.id !== proposalId ||
          result.contact_id !== contactId ||
          result.tenant_id !== tenantId
        ) {
          setPhase('unavailable')
          return
        }
        setProposal(result)
        setPhase('ready')
      })
      .catch(() => {
        if (active) setPhase('error')
      })
    return () => {
      active = false
    }
  }, [proposalId, contactId, tenantId, retry])

  async function decide(action: 'accept' | 'reject') {
    if (
      !proposal ||
      phase !== 'ready' ||
      item.capability !== 'ready' ||
      !item.actions?.includes(action) ||
      proposal.status !== 'proposed'
    )
      return
    if (action === 'reject' && !reason.trim()) return
    setPhase('saving')
    setMessage(null)
    try {
      const result =
        action === 'accept'
          ? await acceptProposal(proposal.id)
          : await rejectProposal(proposal.id, reason.trim())
      if (
        result.id !== proposal.id ||
        result.contact_id !== contactId ||
        result.tenant_id !== tenantId ||
        result.status !== (action === 'accept' ? 'accepted' : 'rejected')
      )
        throw new Error('Unexpected proposal result')
      setProposal(result)
      setPhase('ready')
      setMessage(t(action === 'accept' ? 'accepted' : 'rejected'))
      onChanged()
    } catch {
      setPhase('ready')
      setMessage(t('decisionFailed'))
    }
  }

  const waiting = phase === 'loading'
  return (
    <section aria-label={t('proposalDetail')} className={local.proposal}>
      <div className={local.proposalHead}>
        <h3 className={local.readyTitle}>{t('proposalDetail')}</h3>
        <TextAction onClick={onClose}>{t('closeDetail')}</TextAction>
      </div>
      {waiting ? <LoadingRows label={t('loadingProposal')} /> : null}
      {phase === 'error' ? (
        <StateNotice
          kind="error"
          message={t('proposalReadFailed')}
          action={{ label: t('retryProposal'), onAction: () => setRetry((value) => value + 1) }}
        />
      ) : null}
      {phase === 'unavailable' ? <p>{t('proposalIdentityUnavailable')}</p> : null}
      {proposal ? (
        <>
          <h4 className={local.readyTitle}>{proposal.title}</h4>
          <p>{t('proposalStatus', { status: proposal.status })}</p>
          <p>{t('proposalType', { type: proposal.type })}</p>
          <p className={local.proposalText}>{proposal.final_text ?? proposal.original_text}</p>
          <dl className={styles.facts}>
            <dt>{t('author')}</dt>
            <dd>{proposal.agent_id}</dd>
            <dt>{t('created')}</dt>
            <dd>
              <time dateTime={proposal.created_at}>{proposal.created_at}</time>
            </dd>
            <dt>{t('updated')}</dt>
            <dd>
              <time dateTime={proposal.updated_at}>{proposal.updated_at}</time>
            </dd>
            <dt>{t('version')}</dt>
            <dd>{proposal.updated_at}</dd>
            <dt>{t('sourceReferences')}</dt>
            <dd>{item.source_refs?.join(', ') || t('sourcesUnknown')}</dd>
          </dl>
          {item.capability === 'ready' &&
          proposal.status === 'proposed' &&
          item.actions?.includes('accept') ? (
            <Button size="sm" disabled={phase !== 'ready'} onClick={() => void decide('accept')}>
              {t('acceptProposal')}
            </Button>
          ) : null}
          {item.capability === 'ready' &&
          proposal.status === 'proposed' &&
          item.actions?.includes('reject') ? (
            <div className={local.proposalReject}>
              <Field label={t('rejectReason')}>
                <Input
                  id="contact-proposal-reject-reason"
                  size="sm"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                />
              </Field>
              <Button
                variant="neutral"
                size="sm"
                disabled={phase !== 'ready' || !reason.trim()}
                onClick={() => void decide('reject')}
              >
                {t('rejectProposal')}
              </Button>
            </div>
          ) : null}
          <p className={styles.rowMeta}>{t('snoozeUnavailable')}</p>
        </>
      ) : null}
      {message ? <p role="status">{message}</p> : null}
    </section>
  )
}
