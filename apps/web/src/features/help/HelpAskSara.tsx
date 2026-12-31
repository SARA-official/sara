'use client'

import { useRouter } from 'next/navigation'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Avatar, Button, Textarea } from '@/design-system'
import { chatPromptHref } from '@/lib/chat-navigation'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'

import styles from './HelpAskSara.module.css'

export function HelpAskSara() {
  const t = useTranslations('help.askSara')
  const router = useRouter()
  const [draft, setDraft] = useState('')
  const [isOpeningChat, setIsOpeningChat] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const canContinue = Boolean(draft.trim())

  useEffect(() => {
    router.prefetch('/chat')
  }, [router])

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canContinue || isOpeningChat) return

    setIsOpeningChat(true)
    textareaRef.current?.blur()
    router.push(chatPromptHref(draft.trim(), { autoStart: true }), { scroll: false })
  }

  return (
    <section className={styles.root} aria-labelledby="help-ask-sara-title">
      <div className={styles.identity}>
        <Avatar
          decorative
          size="lg"
          src={SARA_PORTRAIT_SRC ?? undefined}
        />
        <div className={styles.copy}>
          <span className={styles.eyebrow}>{t('eyebrow')}</span>
          <h2 id="help-ask-sara-title" className={styles.title}>
            {t('title')}
          </h2>
          <p className={styles.description}>{t('description')}</p>
        </div>
      </div>

      <form className={styles.form} onSubmit={handleSubmit}>
        <div className={styles.field}>
          <label className={styles.label} htmlFor="help-ask-sara-draft">
            {t('label')}
          </label>
          <Textarea
            id="help-ask-sara-draft"
            aria-describedby="help-ask-sara-hint"
            disabled={isOpeningChat}
            ref={textareaRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={t('placeholder')}
            rows={2}
          />
          <p id="help-ask-sara-hint" className={styles.hint}>
            {t('hint')}
          </p>
        </div>

        <Button
          className={styles.submit}
          type="submit"
          loading={isOpeningChat}
          disabled={!canContinue}
        >
          {isOpeningChat ? t('opening') : t('submit')}
        </Button>
      </form>
    </section>
  )
}
