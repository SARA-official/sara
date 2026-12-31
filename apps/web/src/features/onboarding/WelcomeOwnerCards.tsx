'use client'

import { useRef, type FormEvent } from 'react'
import { Button, Card, Input, Label } from '@/design-system'
import { welcomeSetupMessages } from './setup-messages'
import type { WelcomeCardProps } from './WelcomeModelCards'
import rows from './ButtonRow.module.css'
import styles from './WelcomeScreen.module.css'

export function WelcomeCreateOwner({ state, text, pending, run }: WelcomeCardProps) {
  const copy = welcomeSetupMessages(state.locale)
  const passwordInput = useRef<HTMLInputElement>(null)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const field = passwordInput.current
    if (!field) return
    const fields = new FormData(event.currentTarget)
    const name = String(fields.get('name') ?? '').trim()
    const email = String(fields.get('email') ?? '').trim()
    const password = field.value
    field.value = ''
    if (name && email && password) void run({ type: 'create-owner', name, email, password })
  }

  return (
    <Card size="lg">
      <form className={styles.card} method="post" onSubmit={submit}>
        <h2>{copy.accountTitle}</h2>
        <p>{copy.accountPrompt}</p>
        <div className={styles.ownerFields}>
          <div className={styles.field}>
            <Label htmlFor="welcome-owner-name">{text.nameInput}</Label>
            <Input id="welcome-owner-name" name="name" autoComplete="name" defaultValue={state.name} disabled={pending} required />
          </div>
          <div className={styles.field}>
            <Label htmlFor="welcome-owner-email">{text.email}</Label>
            <Input id="welcome-owner-email" name="email" type="email" autoComplete="email" defaultValue={state.ownerEmail} disabled={pending} required aria-describedby="welcome-owner-email-hint" />
            <p className={styles.note} id="welcome-owner-email-hint">{copy.emailHint}</p>
          </div>
        </div>
        <div className={styles.field}>
          <Label htmlFor="welcome-owner-password">{text.password}</Label>
          <Input ref={passwordInput} id="welcome-owner-password" type="password" autoComplete="new-password" disabled={pending} required />
        </div>
        <div className={rows.row}>
          <Button type="submit" disabled={pending}>{copy.createAccount}</Button>
        </div>
      </form>
    </Card>
  )
}
