'use client'

/**
 * The entry screen: what `/chat` shows before the first turn exists.
 *
 * Composition is the Flow A Calm "1 Entry" screen — a 56px round still portrait, the artefact
 * headline, and a row of starter chips. The 600px content measure and the `0 32px` page padding
 * belong to `ChatScreen`; this pane only owns what sits inside them (00-D §2.4 Rev 3).
 *
 * Three rules shape it:
 *
 * - There is no explanatory paragraph. The owner cut it on 2026-08-13: the headline asks the
 *   question and the chips answer it, so a line describing how the product works was the one thing
 *   on the screen addressed to nobody. The space it held is left as space.
 * - The video avatar is retired (D-7). This is a still image, and there is no other imagery. When
 *   no still exists the space stays empty — D-10 forbids standing a mark or a monogram where the
 *   portrait goes, so nothing is substituted.
 * - The headline uses the artefact serif at 30/38 through `--sara-text-artifact-title-*`. Flow A
 *   draws it at 32/41, which exists in no token; 00-D §2.2 rules that the nearest token is used and
 *   the pairing recorded as a design discrepancy rather than hardcoded.
 * - Starter chips are insert-only. `onInsertStarter` fills the composer; nothing here submits, and
 *   the pane holds no send affordance at all.
 */

import { useId } from 'react'
import { useTranslations } from 'next-intl'

import { Button, cn, type IconName } from '@/design-system'

import styles from './EntryPane.module.css'

export interface EntryStarter {
  id: string
  /** Saved content, shown and inserted verbatim rather than translated as a catalogue key. */
  text: string
  /**
   * Optional leading glyph, from the icon registry. Omitted chips render label-only rather than
   * falling back to a generic mark.
   */
  iconName?: IconName
}

export interface EntryPaneProps {
  starters: EntryStarter[]
  startersLoading?: boolean
  startersError?: boolean
  /** Insert-only. Never sends. */
  onInsertStarter: (starter: EntryStarter) => void
  /**
   * 56px round still portrait.
   *
   * The screen passes `public/sara-portrait.jpg`, supplied by the product owner on 2026-08-13
   * (6C-parity §7.1). The type stays nullable and the null branch stays tested because D-10 forbids
   * standing a mark where the portrait goes: with no asset the space is blank, not substituted.
   */
  portraitSrc: string | null
  /**
   * The reader's given name, when the shell knows it. Flow A addresses the reader by name; without
   * one the headline asks the same question unaddressed rather than greeting a placeholder.
   */
  userName?: string | null
  className?: string
}

export function EntryPane({
  starters,
  startersLoading = false,
  startersError = false,
  onInsertStarter,
  portraitSrc,
  userName = null,
  className,
}: EntryPaneProps) {
  const t = useTranslations('chat')
  const headingId = useId()

  return (
    <section
      aria-labelledby={headingId}
      className={cn(styles.entry, className)}
      data-sara-chat-pane="entry"
      data-starter-count={starters.length}
    >
      <div className={styles.inner}>
        {/* The portrait repeats nothing the headline does not already say, so it is decorative and
            the empty case leaves the space blank rather than filling it. */}
        <div
          aria-hidden="true"
          className={styles.portrait}
          data-portrait={portraitSrc ? 'still' : 'absent'}
        >
          {portraitSrc ? (
            // A 56px fixed-size still needs no responsive pipeline, and the source may be an
            // app-relative or an absolute asset path.
            // eslint-disable-next-line @next/next/no-img-element
            <img alt="" className={styles.portraitImage} height={56} src={portraitSrc} width={56} />
          ) : null}
        </div>

        <h1 className={styles.headline} id={headingId}>
          {userName ? t('entry.headlineNamed', { name: userName }) : t('entry.headline')}
        </h1>

        <ul
          aria-label={t('entry.startersLabel')}
          aria-busy={startersLoading || undefined}
          className={styles.starters}
        >
          {!startersLoading && starters.map((starter) => (
            <li className={styles.starterItem} key={starter.id}>
              <Button
                data-starter-id={starter.id}
                leadingIcon={starter.iconName}
                onClick={() => onInsertStarter(starter)}
                shape="pill"
                variant="neutral"
              >
                {starter.text}
              </Button>
            </li>
          ))}
        </ul>
        {startersError ? (
          <p className={styles.startersError} role="status">{t('entry.startersUnavailable')}</p>
        ) : null}
      </div>
    </section>
  )
}
