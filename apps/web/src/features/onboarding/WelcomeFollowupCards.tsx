'use client'

import { useRef, useState, type FormEvent } from 'react'
import type { ConnectProvider } from '@/features/provider-connect/api'
import { connectedLine, connectedParts } from '@/features/provider-connect/line'
import { providerConnectMessages } from '@/features/provider-connect/messages'
import { ProviderConnectForm } from '@/features/provider-connect/ProviderConnectForm'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Alert, Avatar, Button, Card, Input, Label, SaraIcon } from '@/design-system'
import type { WelcomeMessages } from './messages'
import type { WelcomeConnection, WelcomeConnectionStatusFacts, WelcomeState } from './model'
import { previewConnectionMessages } from './preview-connection-messages'
import { WelcomeModelCostDetails, WelcomePicker, type WelcomeCardProps } from './WelcomeModelCards'
import { welcomeModelCostText } from './welcome-model-costs'
import { welcomeCalendarSyncMessage } from './connection-messages'
import rows from './ButtonRow.module.css'
import styles from './WelcomeScreen.module.css'

interface WelcomeSensitiveCardProps extends WelcomeCardProps {
  onSensitiveChange: (value: boolean) => void
}

export function WelcomeBackgroundModel({ state, text, pending, run }: WelcomeCardProps) {
  const models = state.backgroundModels ?? []
  const [picked, setPicked] = useState(state.recommendedBackgroundModelId ?? state.costModels?.background?.id ?? state.costModels?.main?.id)
  const model = models.find(option => option.id === picked) ?? models[0]
  return (
    <Card size="lg">
      <div className={styles.card}>
        <h2>{text.backgroundTitle}</h2>
        {model ? <>
          <div className={styles.summary}>
            <div><p className={styles.note}>{model.providerLabel}</p><p className={styles.modelName}>{model.label}</p></div>
            {model.id === state.recommendedBackgroundModelId && <p className={styles.note}>{text.recommended}</p>}
          </div>
          <Accordion type="single" collapsible>
            <AccordionItem value="background-selection">
              <AccordionTrigger>{text.adjust}</AccordionTrigger>
              <AccordionContent>
                <div className={styles.card}>
                  <div className={styles.field}>
                    <Label htmlFor="welcome-background-model">{text.model}</Label>
                    <WelcomePicker id="welcome-background-model" label={text.model} value={model.id} options={models} disabled={pending} onChange={setPicked} />
                  </div>
                  <WelcomeModelCostDetails role="background" model={model} locale={state.locale} text={text} costModels={state.costModels} />
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </> : <Alert tone="info">{text.unavailable}</Alert>}
        <div className={rows.row}>
          <span className={rows.out}><Button variant="ghost" disabled={pending} onClick={() => void run({ type: 'skip', step: 'background-model' })}>{text.later}</Button></span>
          {model && <Button loading={pending} onClick={() => void run({ type: 'select-background-model', modelId: model.id })}>{text.confirm}</Button>}
        </div>
      </div>
    </Card>
  )
}

export function WelcomeDecisionModel({ state, text, pending, run, onSensitiveChange }: WelcomeSensitiveCardProps) {
  const [showKey, setShowKey] = useState(false)
  const keyInput = useRef<HTMLInputElement>(null)
  const updateShowKey = (open: boolean) => {
    setShowKey(open)
    onSensitiveChange(open)
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const apiKey = keyInput.current?.value
    if (keyInput.current) keyInput.current.value = ''
    void run({ type: 'connect-decision-model', apiKey }).then(connected => {
      if (connected) updateShowKey(false)
    })
  }
  return (
    <Card size="lg">
      <form className={styles.card} method="post" onSubmit={submit}>
        <h2>{text.decisionTitle}</h2>
        <a href="https://console.typesafe.ai/login" target="_blank" rel="noreferrer" className={styles.link}>{text.typeSafeAccount}</a>
        <Accordion type="single" collapsible>
          <AccordionItem value="decision-cost">
            <AccordionTrigger>{welcomeModelCostText(state.locale).details}</AccordionTrigger>
            <AccordionContent>
              <WelcomeModelCostDetails role="decision" model={state.decision?.model} locale={state.locale} text={text} costModels={state.costModels} />
            </AccordionContent>
          </AccordionItem>
        </Accordion>
        {showKey && <div className={styles.field}>
          <Label htmlFor="welcome-decision-key">{text.apiKey}</Label>
          <Input ref={keyInput} id="welcome-decision-key" type="password" autoComplete="off" required />
        </div>}
        <div className={rows.row}>
          <span className={rows.out}>
            {showKey ? <Button type="button" variant="ghost" disabled={pending} onClick={() => updateShowKey(false)}>{text.back}</Button> :
              <Button type="button" variant="ghost" disabled={pending} onClick={() => void run({ type: 'skip', step: 'decision-model' })}>{text.later}</Button>}
          </span>
          {state.decision?.needsCredential && !showKey ?
            <Button type="button" disabled={pending} onClick={() => updateShowKey(true)}>{text.enterKey}</Button> :
            <Button type="submit" disabled={!state.decision} loading={pending}>{text.connect}</Button>}
        </div>
      </form>
    </Card>
  )
}

const connectionNames: Record<WelcomeConnection, string> = { google: 'Google', microsoft: 'Microsoft', imap: 'IMAP', icloud: 'iCloud' }

function ProviderConnectionFacts({ facts, locale, text }: { facts: WelcomeConnectionStatusFacts | undefined; locale: WelcomeState['locale']; text: WelcomeMessages }) {
  // Four times "not connected" says nothing the choice does not already say.
  if (facts?.account !== 'connected') return null
  const { account, mailbox, calendar, sync, disconnected, pending, unknown, synced, failed } = previewConnectionMessages(locale)
  const connection = { connected: text.connected, pending: disconnected, unknown }
  const initialSync = { pending, syncing: text.syncing, unknown, synced, failed }

  return (
    <>
      <span className={styles.note}>{account} · {connection[facts.account]}</span>
      <span className={styles.note}>{mailbox} · {connection[facts.mailbox]}</span>
      <span className={styles.note}>{calendar} · {connection[facts.calendar]}</span>
      <span className={styles.note}>{sync} · {initialSync[facts.initialSync]}</span>
    </>
  )
}

export function connectedProviderLine(locale: WelcomeState['locale'], connections: WelcomeState['connections']) {
  const connected = connections?.connected
  return connected ? connectedLine(locale, connected.provider === 'icloud' ? 'icloud' : 'other', connected.parts) : null
}

export function WelcomeConnectionStatus({ connections, locale, text }: Pick<WelcomeState, 'connections' | 'locale'> & { text: WelcomeMessages }) {
  if (!connections) return null
  if (connections.connected) {
    const line = connectedProviderLine(locale, connections)
    return line ? <Alert tone="success" title={line} /> : null
  }
  const { mailbox, calendar, lastConnectedProvider } = connections
  if (connections.providerStatus) {
    if (!lastConnectedProvider) return null
    const facts = connections.providerStatus[lastConnectedProvider]
    if (!facts || facts.account !== 'connected') return null
    const scope = facts.mailbox === 'connected' && facts.calendar === 'connected' ? text.mailCalendar
      : facts.mailbox === 'connected' ? text.mailOnly : facts.calendar === 'connected' ? text.calendarOnly : undefined
    const { sync, pending, synced, failed, unknown } = previewConnectionMessages(locale)
    const status = { pending, syncing: text.syncing, synced, failed, unknown }
    return <Alert
      tone={facts.initialSync === 'failed' ? 'warning' : 'success'}
      title={[lastConnectedProvider === 'imap' ? providerConnectMessages(locale).otherProvider : connectionNames[lastConnectedProvider], scope, text.connected].filter(Boolean).join(' · ')}
      description={`${sync} · ${status[facts.initialSync]}`}
    />
  }
  const calendarSync = connections.calendarSync
  const warning = calendarSync === 'failed' && <Alert tone="warning">{welcomeCalendarSyncMessage(locale, 'failed')}</Alert>
  if (mailbox === 'pending' && calendar === 'pending') return warning || null

  const scope = lastConnectedProvider === 'icloud' || mailbox === 'pending'
    ? text.calendarOnly
    : lastConnectedProvider === 'imap' || calendar === 'pending' ? text.mailOnly : text.mailCalendar
  const labels = lastConnectedProvider ? [connectionNames[lastConnectedProvider], scope] : [scope]
  const syncing = (lastConnectedProvider !== 'icloud' && mailbox === 'syncing')
    || (lastConnectedProvider !== 'imap' && calendar === 'syncing')
  return <>
    <Alert
      tone="success"
      title={[...labels, text.connected].join(' · ')}
      description={syncing ? text.syncing : calendarSync === 'pending'
        ? welcomeCalendarSyncMessage(locale, 'pending') : undefined}
    />
    {warning}
  </>
}

export function WelcomeConnectAccounts({ state, text, pending, run, connect, onSensitiveChange }: WelcomeSensitiveCardProps & { connect?: ConnectProvider }) {
  const [provider, setProvider] = useState<'imap' | 'icloud'>()
  const connections = state.connections
  const providerText = providerConnectMessages(state.locale)
  const name = (value: WelcomeConnection) => value === 'imap' ? providerText.otherProvider : connectionNames[value]
  function selectConnection(value: WelcomeConnection) {
    if (value === 'google' || value === 'microsoft') void run({ type: value === 'google' ? 'connect-google' : 'connect-microsoft' })
    else {
      setProvider(value)
      onSensitiveChange(true)
    }
  }
  function close() {
    setProvider(undefined)
    onSensitiveChange(false)
  }

  return (
    <Card size="lg">
      {provider ? <div className={styles.card}>
        <h2>{name(provider)}</h2>
        <ProviderConnectForm
          key={provider}
          provider={provider === 'icloud' ? 'icloud' : 'other'}
          locale={state.locale}
          connect={connect}
          onBack={close}
          onDone={async result => {
            const done = await run({ type: 'provider-connected', provider, parts: connectedParts(result) })
            if (done) close()
            return done
          }}
        />
      </div> : <div className={styles.card}>
        <h2>{text.connectionsTitle}</h2>
        {connections?.available.length ? <div className={styles.connections}>
          {connections.available.map(value => (
            <Card key={value} size="sm" interactive disabled={pending} onActivate={() => selectConnection(value)} aria-label={name(value)} aria-describedby={`welcome-connection-${value}`}>
              <span className={styles.connectionOption}>
                <SaraIcon name={value === 'imap' ? 'navigation.email' : value === 'icloud' ? 'navigation.calendar' : 'navigation.inbox'} size="md" decorative />
                <span>
                  <strong>{name(value)}</strong>
                  <span id={`welcome-connection-${value}`}>
                    <span className={styles.note}>{value === 'imap' || value === 'icloud' ? providerText.allThree : text.mailCalendar}</span>
                    <ProviderConnectionFacts facts={connections.providerStatus?.[value]} locale={state.locale} text={text} />
                  </span>
                </span>
              </span>
            </Card>
          ))}
        </div> : <Alert tone="info">{text.unavailable}</Alert>}
        <div className={rows.row}><span className={rows.out}><Button size="sm" variant="ghost" appearance="quiet" disabled={pending} onClick={() => void run({ type: 'skip', step: 'connections' })}>{text.later}</Button></span></div>
      </div>}
    </Card>
  )
}

export function WelcomeProfilePhoto({ state, text, pending, run }: WelcomeCardProps) {
  const fileInput = useRef<HTMLInputElement>(null)
  const photo = state.sourceProfilePhoto
  return (
    <Card size="lg">
      <div className={styles.card}>
        <h2>{text.photoTitle}</h2>
        {photo ? <div className={styles.connectionOption}>
          <Avatar size="md" src={photo.url} decorative />
          <p>{text.photoFromProvider.replace('{provider}', photo.provider)}</p>
        </div> : <p>{text.photoPrompt}</p>}
        <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) void run({ type: 'upload-profile-photo', file })
        }} />
        <div className={rows.row}>
          <span className={rows.out}>
            <Button size="sm" variant="ghost" appearance="quiet" disabled={pending} onClick={() => void run({ type: 'skip', step: 'profile-photo' })}>{text.later}</Button>
          </span>
          <span className={rows.main}>
            <Button size="sm" variant="secondary" disabled={pending} onClick={() => fileInput.current?.click()}>{text.pickPhoto}</Button>
            {photo && <Button size="sm" loading={pending} onClick={() => void run({ type: 'adopt-provider-photo' })}>{text.adoptPhoto}</Button>}
          </span>
        </div>
      </div>
    </Card>
  )
}
