'use client'

/**
 * A controlled write proposal (§18.4).
 *
 * The card must state three things before anyone can answer it: the **verb** (what would happen),
 * the **target identity** (what it would happen to), and the **consequence** (what changes once it
 * runs). All three come from the backend's `message_params`.
 *
 * Whether a confirmation is required is the backend's gate, not a client rule (6C.4). The card
 * mirrors `requiresConfirmation` and offers the answer only while the proposal is undecided; when
 * the backend requires no confirmation the card says so instead of inventing a button.
 *
 * The target's own identity is stored content and is never translated.
 */

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { Button, SaraIcon } from '@/design-system'

import type { ChatWriteProposalView } from './view-models'
import styles from './WriteProposalCard.module.css'

export type WriteProposalAnswer = 'approve' | 'decline'

export interface WriteProposalCardProps {
  proposal: ChatWriteProposalView
  /** The proposal's own sentence, already resolved to the reader's locale. */
  body: ReactNode
  /** Null when this build cannot answer the proposal from the conversation. */
  onAnswer: ((messageId: string, answer: WriteProposalAnswer) => void) | null
}

export function WriteProposalCard({ proposal, body, onAnswer }: WriteProposalCardProps) {
  const t = useTranslations('chat')
  const tRoot = useTranslations()
  const canAnswer = Boolean(onAnswer) && proposal.requiresConfirmation && !proposal.isDecided

  return (
    <section
      className={styles.root}
      aria-label={t('writeProposal.label')}
      data-requires-confirmation={proposal.requiresConfirmation}
      data-decided={proposal.isDecided}
      data-sara-chat-write-proposal={proposal.messageId}
    >
      <header className={styles.header}>
        <SaraIcon name="entity.proposal" size="sm" decorative />
        <span className={styles.eyebrow}>{t('writeProposal.label')}</span>
      </header>

      <dl className={styles.facts}>
        {proposal.verbKey ? (
          <div className={styles.fact}>
            <dt className={styles.factLabel}>{t('writeProposal.verb')}</dt>
            <dd className={styles.factValue}>{tRoot(proposal.verbKey)}</dd>
          </div>
        ) : null}
        {proposal.targetLabel ? (
          <div className={styles.fact}>
            <dt className={styles.factLabel}>{t('writeProposal.target')}</dt>
            {/* The target's own name, in its own language. */}
            <dd className={styles.factValue}>{proposal.targetLabel}</dd>
          </div>
        ) : null}
        {proposal.consequenceKey ? (
          <div className={styles.fact}>
            <dt className={styles.factLabel}>{t('writeProposal.consequence')}</dt>
            <dd className={styles.factValue}>{tRoot(proposal.consequenceKey)}</dd>
          </div>
        ) : null}
      </dl>

      <div className={styles.body}>{body}</div>

      <p className={styles.gate}>
        {proposal.requiresConfirmation
          ? t('writeProposal.confirmationRequired')
          : t('writeProposal.confirmationNotRequired')}
      </p>

      {canAnswer && onAnswer ? (
        <div className={styles.actions}>
          <Button
            variant="primary"
            size="sm"
            onClick={() => onAnswer(proposal.messageId, 'approve')}
          >
            {t('writeProposal.approve')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onAnswer(proposal.messageId, 'decline')}
          >
            {t('writeProposal.decline')}
          </Button>
        </div>
      ) : null}

      {proposal.isDecided ? <p className={styles.decided}>{t('writeProposal.decided')}</p> : null}
    </section>
  )
}
