'use client'

import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { ProviderConnectRequest, ProviderConnectResponse, ProviderConnectionPart } from '@sara/contracts'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Alert, Button, Checkbox, Field, Input, Label, StatusDot } from '@/design-system'
import { welcomeMessages } from '@/features/onboarding/messages'
import { resolveWelcomeLocale } from '@/features/onboarding/model'
import { connectProviderThroughCore, type ConnectProvider } from './api'
import { providerConnectMessages, type ProviderConnectMessages } from './messages'
import rows from '@/features/onboarding/ButtonRow.module.css'
import styles from './ProviderConnectForm.module.css'

export interface ProviderConnectFormProps {
  provider: 'icloud' | 'other'
  locale: string
  connect?: ConnectProvider
  /** An already connected mailbox: only calendar and contacts are looked for, with its stored password. */
  mailbox?: { id: string }
  /** Prefill for signing an existing connection in again. */
  email?: string
  /** A connection without mailbox is signed in again without asking for one. */
  onlyCalendar?: boolean
  /**
   * Nothing is open any more, or the person leaves the rest for later. Answering `false` says the host
   * could not move on; the form then shows the result with a way to try.
   */
  onDone: (result: ProviderConnectResponse) => void | Promise<boolean | void>
  onBack?: () => void
  backLabel?: string
  /** Settings lets the person choose how far back mail is imported; it goes into the details. */
  mailImport?: { value: ProviderConnectRequest['import']; field: ReactNode }
}

const open = (part: ProviderConnectionPart) =>
  ['needs_confirmation', 'not_found', 'login_refused', 'unreachable'].includes(part.status)

/** A part that is connected stays connected, whatever a later question about another part answers. */
function merge(previous: ProviderConnectResponse | null, next: ProviderConnectResponse): ProviderConnectResponse {
  if (!previous) return next
  const keep = (before: ProviderConnectionPart, after: ProviderConnectionPart) =>
    before.status === 'connected' || after.status === 'skipped' ? before : after
  return { ...next, mail: keep(previous.mail, next.mail), calendar: keep(previous.calendar, next.calendar),
    contacts: keep(previous.contacts, next.contacts), mail_account_id: next.mail_account_id ?? previous.mail_account_id }
}

/** A calendar that connected without contacts is a result, not a question. */
const contactsOnlyMissing = (result: ProviderConnectResponse) =>
  result.calendar.status === 'connected' && result.contacts.status === 'not_found'
const davOpen = (result: ProviderConnectResponse) =>
  !contactsOnlyMissing(result) && (open(result.calendar) || open(result.contacts))
const hasOpenQuestion = (result: ProviderConnectResponse) =>
  ['login_refused', 'unreachable'].includes(result.mail.status) || davOpen(result)

const iCloudDomain = /@(icloud|me|mac)\.com$/i
const statusKey = { connected: 'connected', needs_confirmation: 'needsYes', not_found: 'notFound',
  login_refused: 'refused', unreachable: 'unreachable', skipped: 'skipped' } as const
const tone = { connected: 'success', needs_confirmation: 'warning', not_found: 'neutral',
  login_refused: 'warning', unreachable: 'warning', skipped: 'neutral' } as const
const providerName = { google: 'Google', microsoft: 'Microsoft' } as Record<string, string>

export function ProviderConnectForm({
  provider, locale, connect = connectProviderThroughCore, mailbox, email: initialEmail = '', onlyCalendar = false, onDone, onBack, backLabel, mailImport,
}: ProviderConnectFormProps) {
  const text = providerConnectMessages(locale)
  const id = useId()
  const [email, setEmail] = useState(initialEmail)
  const [password, setPassword] = useState('')
  const [server, setServer] = useState({ host: '', port: '993', secure: true })
  const [mailLogin, setMailLogin] = useState('')
  const [calendarOnly, setCalendarOnly] = useState(onlyCalendar)
  const [details, setDetails] = useState('')
  const [result, setResult] = useState<ProviderConnectResponse | null>(null)
  const [view, setView] = useState<'form' | 'result'>('form')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  /** Addresses and sign-in given for calendar and contacts so far. */
  const given = useRef<Pick<ProviderConnectRequest, 'calendar_url' | 'contacts_url' | 'dav_username' | 'dav_password'>>({})
  const inFlight = useRef(false)
  const apple = provider === 'icloud' || result?.apple === true
  const mailCode = result?.mail.code
  const serverNeeded = mailCode === 'MAIL_SERVER_NEEDED'

  /** `fresh`: the form was filled in again, so nothing said about the previous sign-in counts any more. */
  async function send(fresh = false) {
    if (inFlight.current) return
    if (fresh) given.current = {}
    const previous = fresh ? null : result
    const mailAccountId = mailbox?.id ?? previous?.mail_account_id ?? undefined
    inFlight.current = true
    setBusy(true)
    setFailed(false)
    try {
      const host = server.host.trim()
      const answer = await connect(mailAccountId ? { provider, mail_account_id: mailAccountId, ...given.current } : {
        provider, email: email.trim(), password,
        ...(mailLogin.trim() && { mail_login: mailLogin.trim() }),
        ...(host && { server: { host, port: Number(server.port), secure: server.secure } }),
        ...(calendarOnly && { calendar_only: true }),
        ...(!calendarOnly && mailImport?.value && { import: mailImport.value }),
        ...given.current,
      })
      const merged = merge(previous, answer)
      setResult(merged)
      // Only an answer that connected something leaves the form; otherwise the sign-in needs a change.
      const settled = [merged.mail, merged.calendar, merged.contacts]
        .some(part => part.status === 'connected' || part.status === 'needs_confirmation') || calendarOnly
      // Once nothing is open the conversation goes on by itself; a result with only a button is no step.
      const done = settled && !hasOpenQuestion(merged)
      if (!done) setView(settled ? 'result' : 'form')
      // The stored password of the mailbox serves every later question.
      if (merged.mail_account_id) setPassword('')
      if (answer.mail.code === 'MAIL_SERVER_NEEDED') setDetails('server')
      if (done && await onDone(merged) === false) setView('result')
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
      inFlight.current = false
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void send(true)
  }

  const failure = failed && <Alert tone="danger">{text.failed}</Alert>

  if (mailbox && !result) return (
    <div className={styles.root}>
      {failure}
      <div className={rows.row}>
        {onBack && <span className={rows.out}><Button type="button" variant="ghost" disabled={busy} onClick={onBack}>{backLabel ?? text.back}</Button></span>}
        <Button type="button" loading={busy} onClick={() => void send()}>{text.findCalendar}</Button>
      </div>
    </div>
  )

  // Mail signs in with the iCloud address where the Apple ID is on another domain.
  const askICloudAddress = apple && result?.mail.status === 'login_refused' && !iCloudDomain.test(email.trim())

  if (view === 'result' && result) return (
    <ResultView later={welcomeMessages(resolveWelcomeLocale(locale)).later} key={`${result.calendar.status}:${result.contacts.status}:${result.calendar.host ?? ''}:${result.contacts.host ?? ''}`}
      text={text} result={result} apple={apple} busy={busy} failure={failure}
      calendarOnly={calendarOnly}
      icloud={askICloudAddress ? { value: mailLogin, change: setMailLogin, submit: () => void send() } : undefined}
      onAnswer={answer => {
        given.current = { ...given.current, ...answer }
        void send()
      }}
      onEdit={mailbox ? undefined : () => setView('form')}
      onDone={() => { void onDone(result) }}
    />
  )

  const refused = result?.mail.status === 'login_refused' || (calendarOnly && result?.calendar.status === 'login_refused')
  return (
    <form className={styles.root} method="post" onSubmit={submit}>
      <Field label={apple ? text.appleId : text.email}>
        <Input id={`${id}-email`} type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} required
          value={email} onChange={event => setEmail(event.target.value)} />
      </Field>
      <Field label={apple ? text.appPassword : text.password}
        description={apple ? <>{text.appPasswordHint}{' '}
          <a className={styles.link} href="https://support.apple.com/102654" target="_blank" rel="noopener noreferrer">{text.appPasswordLink}</a></> : undefined}>
        <Input id={`${id}-password`} type="password" autoComplete="off" required
          value={password} onChange={event => setPassword(event.target.value)} />
      </Field>
      {askICloudAddress && <Field label={text.icloudAddress} description={text.icloudHint}>
        <Input id={`${id}-icloud`} type="email" autoCapitalize="none" spellCheck={false}
          value={mailLogin} onChange={event => setMailLogin(event.target.value)} />
      </Field>}
      {serverNeeded && <Alert tone="info">{text.serverNeeded}</Alert>}
      {result?.mail.status === 'not_found' && providerName[result.mail.host ?? ''] &&
        <Alert tone="info">{text.signInWith.replaceAll('{provider}', providerName[result.mail.host!]!)}</Alert>}
      {refused && <Alert tone="warning">{text.mailRefused}</Alert>}
      {result?.mail.status === 'unreachable' && <Alert tone="warning">{text.mailUnreachable}</Alert>}
      {(provider === 'other' || mailImport) && <Accordion type="single" collapsible value={details} onValueChange={setDetails}>
        <AccordionItem value="server">
          <AccordionTrigger>{provider === 'other' ? text.details : text.moreOptions}</AccordionTrigger>
          <AccordionContent>
            <div className={styles.stack}>
              {provider === 'other' && <>
              <div className={styles.serverPort}>
                <Field label={text.server}>
                  <Input id={`${id}-host`} autoCapitalize="none" spellCheck={false} required={serverNeeded && !calendarOnly}
                    value={server.host} onChange={event => setServer({ ...server, host: event.target.value })} />
                </Field>
                <Field label={text.port}>
                  <Input id={`${id}-port`} type="number" inputMode="numeric" min="1" max="65535" required
                    value={server.port} onChange={event => setServer({ ...server, port: event.target.value })} />
                </Field>
              </div>
              <div className={styles.choice}>
                <Checkbox id={`${id}-secure`} flush checked={server.secure}
                  onCheckedChange={checked => setServer({ ...server, secure: checked === true })} />
                <Label htmlFor={`${id}-secure`}>{text.encrypted}</Label>
              </div>
              <Field label={text.loginName}>
                <Input id={`${id}-login`} autoCapitalize="none" spellCheck={false}
                  value={mailLogin} onChange={event => setMailLogin(event.target.value)} />
              </Field>
              </>}
              {!calendarOnly && mailImport?.field}
            </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>}
      <div className={styles.choice}>
        <Checkbox id={`${id}-calendar-only`} size="sm" flush checked={calendarOnly}
          onCheckedChange={checked => setCalendarOnly(checked === true)} />
        <Label htmlFor={`${id}-calendar-only`}>{text.calendarOnly}</Label>
      </div>
      {failure}
      <div className={rows.row}>
        {onBack && <span className={rows.out}><Button type="button" variant="ghost" disabled={busy} onClick={onBack}>{backLabel ?? text.back}</Button></span>}
        <Button type="submit" loading={busy}>{text.connect}</Button>
      </div>
    </form>
  )
}

type DavAnswer = Pick<ProviderConnectRequest, 'calendar_url' | 'contacts_url' | 'dav_username' | 'dav_password'>

/** One line per part and the single open question, if there is one. */
function ResultView({ later, text, result, apple, busy, failure, calendarOnly, icloud, onAnswer, onEdit, onDone }: {
  later: string
  text: ProviderConnectMessages
  result: ProviderConnectResponse
  apple: boolean
  busy: boolean
  failure: ReactNode
  calendarOnly: boolean
  icloud?: { value: string; change: (value: string) => void; submit: () => void }
  onAnswer: (answer: DavAnswer) => void
  onEdit?: () => void
  onDone: () => void
}) {
  const id = useId()
  const [address, setAddress] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [badAddress, setBadAddress] = useState(false)
  const { calendar, contacts, mail } = result
  const dav = [calendar, contacts]
  const confirm = dav.find(part => part.status === 'needs_confirmation')
  const signIn = !confirm && dav.find(part => part.status === 'login_refused')
  const needsPassword = confirm?.code === 'PASSWORD_NEEDED'
  const slow = dav.some(part => part.code === 'TIMEOUT')
  const retry = !confirm && !signIn && (slow || apple && dav.some(part => part.status === 'unreachable'))
  const askAddress = !confirm && !signIn && !apple && davOpen(result)
  const refusedQuestion = calendar.status !== 'login_refused' ? text.contactsLoginQuestion
    : contacts.status === 'login_refused' ? text.bothLoginQuestion : text.davLoginQuestion
  const parts = [
    ...calendarOnly && mail.status === 'skipped' ? [] : [[text.mail, mail] as const],
    [text.calendar, calendar] as const, [text.contacts, contacts] as const,
  ]

  function addresses(value: (part: ProviderConnectionPart) => string | undefined): DavAnswer {
    const calendarUrl = calendar.status === 'connected' ? undefined : value(calendar)
    const contactsUrl = contacts.status === 'connected' ? undefined : value(contacts)
    return { ...(calendarUrl && { calendar_url: calendarUrl }), ...(contactsUrl && { contacts_url: contactsUrl }) }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // A yes counts for the host that was named and no other; a second host is asked about next.
    if (confirm) onAnswer({ ...needsPassword && { dav_password: password },
      ...addresses(part => part.status === 'needs_confirmation' && part.host === confirm.host ? part.url : undefined) })
    else if (signIn) onAnswer({ dav_username: username.trim(), dav_password: password,
      ...addresses(part => part.status === 'login_refused' ? part.url : undefined) })
    else if (askAddress && !(slow && !address.trim())) {
      const typed = address.trim()
      let url: URL | undefined
      try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`) } catch { url = undefined }
      if (!url || url.protocol !== 'https:' || url.port || url.username || url.password) { setBadAddress(true); return }
      onAnswer(addresses(() => url.href))
    } else onAnswer({})
  }

  const questionOpen = !!(confirm || signIn || retry || askAddress)
  return (
    <div className={styles.root}>
      <ul className={styles.parts} aria-live="polite">
        {parts.map(([label, part]) => <li key={label} className={styles.part}>
          <span>{label}</span>
          <StatusDot tone={tone[part.status]}>{text[statusKey[part.status]]}</StatusDot>
        </li>)}
      </ul>
      {mail.status === 'login_refused' && (icloud ? <form className={styles.stack} onSubmit={event => { event.preventDefault(); icloud.submit() }}>
        <Field label={text.icloudAddress} description={text.icloudHint}>
          <Input id={`${id}-icloud`} type="email" autoCapitalize="none" spellCheck={false} required
            value={icloud.value} onChange={event => icloud.change(event.target.value)} />
        </Field>
        <div className={rows.row}><Button type="submit" variant="secondary" loading={busy}>{text.connect}</Button></div>
      </form> : <Alert tone="warning">{text.mailRefused}</Alert>)}
      {mail.status === 'unreachable' && <Alert tone="warning">{text.mailUnreachable}</Alert>}
      {(mail.status === 'login_refused' && !icloud || mail.status === 'unreachable') && onEdit &&
        <div className={rows.row}><Button type="button" variant="secondary" disabled={busy} onClick={onEdit}>{text.details}</Button></div>}
      {questionOpen ? <form className={styles.stack} onSubmit={submit}>
        {confirm && <p>{(needsPassword ? text.passwordNeeded : text.confirmQuestion).replace('{host}', confirm.host ?? '')}</p>}
        {needsPassword && <Field label={text.password}>
          <Input id={`${id}-host-password`} type="password" autoComplete="off" required value={password} onChange={event => setPassword(event.target.value)} />
        </Field>}
        {signIn && <>
          <p>{refusedQuestion}</p>
          <Field label={text.davUser}>
            <Input id={`${id}-user`} autoCapitalize="none" spellCheck={false} required value={username} onChange={event => setUsername(event.target.value)} />
          </Field>
          <Field label={text.password}>
            <Input id={`${id}-password`} type="password" autoComplete="off" required value={password} onChange={event => setPassword(event.target.value)} />
          </Field>
        </>}
        {retry && <p>{slow ? text.slow : text.davUnreachable}</p>}
        {/* A server that is always slow: the address is offered next to trying again. */}
        {askAddress && <>
          {!slow && <p>{open(calendar) ? calendar.status === 'unreachable' ? text.davUnreachable : text.calendarAddressQuestion : text.contactsAddressQuestion}</p>}
          <Field label={text.davAddress} error={badAddress ? text.addressInvalid : undefined}>
            <Input id={`${id}-address`} inputMode="url" autoCapitalize="none" spellCheck={false} required={!slow} value={address}
              onChange={event => { setAddress(event.target.value); setBadAddress(false) }} />
          </Field>
        </>}
        {failure}
        <div className={rows.row}>
          <span className={rows.out}><Button type="button" variant="ghost" disabled={busy} onClick={onDone}>{later}</Button></span>
          <Button type="submit" loading={busy}>{confirm ? text.confirmYes : retry && !address.trim() ? text.retry : text.connect}</Button>
        </div>
      </form> : <>
        {failure}
        <div className={rows.row}><span className={rows.out}><Button type="button" variant="ghost" disabled={busy} onClick={onDone}>{later}</Button></span></div>
      </>}
    </div>
  )
}
