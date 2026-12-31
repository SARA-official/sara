'use client'

import { Fragment, useEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { Alert, Avatar, Button, ComposerBar, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/design-system'
import { ChatLeadIn } from '@/features/chat/panes/conversation/ChatLeadIn'
import { MarkdownBody } from '@/features/chat/panes/conversation/MarkdownBody'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'
import { WelcomeBackgroundModel, WelcomeConnectAccounts, WelcomeConnectionStatus, connectedProviderLine, WelcomeDecisionModel, WelcomeProfilePhoto } from './WelcomeFollowupCards'
import { WelcomeConfirmModel, WelcomeConnectModel, type WelcomeCardProps } from './WelcomeModelCards'
import { WelcomeModelRecovery } from './WelcomeModelRecovery'
import { WelcomeCreateOwner } from './WelcomeOwnerCards'
import { welcomeMessages } from './messages'
import { resolveWelcomeLocale, welcomeLocales, type WelcomeAction, type WelcomeActions, type WelcomeState, type WelcomeTurn } from './model'
import { onboardingStepAfter } from '@sara/contracts/src/onboarding/flow'
import { welcomeSetupMessages, welcomeSetupWaitingMessages } from './setup-messages'
import { welcomeGuidance, welcomeText } from './guidance-messages'
import { welcomeFlow } from './welcome-flow'
import { welcomeGreeting } from './welcome-greeting'
import { welcomeProblem, welcomeProblemText, type WelcomeProblem } from './welcome-problems'
import rows from './ButtonRow.module.css'
import styles from './WelcomeScreen.module.css'

export type { WelcomeAction, WelcomeActions, WelcomeState } from './model'

export interface WelcomeScreenProps {
  state: WelcomeState
  actions: WelcomeActions
  showUserInitials?: boolean
  setupFailed?: 'retry' | 'registration-open'
  entryStatus?: ReactNode
}

function WelcomeTurnRow({ turn, state, marker, showUserInitials, note }: { turn: WelcomeTurn; state: WelcomeState; marker?: Ref<HTMLDivElement>; showUserInitials?: boolean; note?: string }) {
  if (turn.role === 'user') {
    return (
      <div ref={marker} className={styles.userTurn} lang={turn.language}>
        <p>{turn.content}</p>
        {(state.avatarUrl || (showUserInitials && state.name)) && <Avatar size="sm" src={state.avatarUrl} name={state.name} decorative />}
      </div>
    )
  }
  return (
    <div ref={marker} className={styles.assistantTurn} lang={turn.language}>
      <Avatar size="sm" src={SARA_PORTRAIT_SRC ?? undefined} name="SARA" />
      <div className={styles.answer}>
        <MarkdownBody content={turn.content} density="chat-reply" />
        {note && <p className={styles.note}>{note}</p>}
      </div>
    </div>
  )
}

function WelcomeScript({ children, locale }: { children: ReactNode; locale: WelcomeState['locale'] }) {
  return (
    <div className={styles.assistantTurn} lang={locale}>
      <Avatar size="sm" src={SARA_PORTRAIT_SRC ?? undefined} name="SARA" />
      <p>{children}</p>
    </div>
  )
}

function WelcomeCard({ card, connect, onSensitiveChange }: { card: WelcomeCardProps; connect: WelcomeActions['connectProvider']; onSensitiveChange: (value: boolean) => void }) {
  switch (card.state.step) {
    case 'connect-model': return <WelcomeConnectModel {...card} />
    case 'select-model': return card.state.canRetryModelDiscovery ? <WelcomeModelRecovery {...card} /> : <WelcomeConfirmModel {...card} />
    case 'create-owner': return <WelcomeCreateOwner {...card} />
    case 'background-model': return <WelcomeBackgroundModel {...card} />
    case 'decision-model': return <WelcomeDecisionModel {...card} onSensitiveChange={onSensitiveChange} />
    case 'connections': return <WelcomeConnectAccounts {...card} connect={connect} onSensitiveChange={onSensitiveChange} />
    case 'profile-photo': return <WelcomeProfilePhoto {...card} />
    default: return null
  }
}

export function WelcomeScreen({ state, actions, showUserInitials, setupFailed, entryStatus }: WelcomeScreenProps) {
  const text = welcomeMessages(state.locale)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<{ step: WelcomeState['step']; problem?: WelcomeProblem } | null>(null)
  const [greetingTried, setGreetingTried] = useState(false)
  const [sensitiveStep, setSensitiveStep] = useState<WelcomeState['step'] | null>(null)
  const actionInFlight = useRef(false)
  const latestTurn = useRef<HTMLDivElement>(null)
  const firstModelReply = useRef<HTMLDivElement>(null)
  const pending = busy || Boolean(state.busy || entryStatus)
  const isGreeting = state.step === 'name'
  const isSetupStart = state.step === 'setup-waiting'
  const isChoosingModel = state.step === 'connect-model' || state.step === 'select-model'
  const greeting = welcomeGreeting[state.locale]
  const isFirstAnswer = state.step === 'greeting'
  // A member is asked for a model only where the workspace has none: then the card names the admin.
  const asksForModel = !isFirstAnswer && (state.isAdmin !== false || isChoosingModel)
  const showNameExchange = !isGreeting && !isSetupStart && (isChoosingModel || isFirstAnswer || state.turns.length > 0)
  const firstUserTurnId = state.turns.find(turn => turn.role === 'user')?.id
  const storedName = showNameExchange && !firstUserTurnId ? state.name : undefined
  const isCreatingOwner = state.step === 'create-owner'
  const isCredentialStep = isSetupStart || isCreatingOwner || isFirstAnswer || state.step === 'connect-model' || state.step === 'select-model' || sensitiveStep === state.step
  const hasComposer = isGreeting || !isCredentialStep
  const guidance = welcomeGuidance(state.locale)
  const flow = welcomeFlow(state.flow)
  const modelPrompt = welcomeText(state.isAdmin ? flow.texts.modelPrompt : flow.texts.modelPromptMember, state.locale)
  // The photo card asks its question itself.
  const followup = flow.followup.find(entry => entry.step === state.step && entry.step !== 'profile-photo')
  const prompt = followup ? welcomeText(followup.prompt, state.locale)
    : state.step === 'complete' && state.turns.some(turn => turn.role === 'assistant') ? welcomeText(flow.texts.finished, state.locale) : null
  const comesAfter = (step: 'profile-photo' | 'background-model') => state.step === onboardingStepAfter(flow, step, state.isAdmin === true)
  const cardAfter = isChoosingModel || isFirstAnswer || isCreatingOwner
    ? state.turns.length
    : state.cardAfterTurnId ? state.turns.findIndex(turn => turn.id === state.cardAfterTurnId) + 1 : 0

  useEffect(() => {
    if (!state.turns.length || isChoosingModel) return
    const target = isCreatingOwner ? firstModelReply.current : latestTurn.current
    target?.scrollIntoView({ block: 'nearest' })
  }, [isChoosingModel, isCreatingOwner, state.turns.length, state.cardLoading])

  const guidanceLine = state.answersWith && [
    guidance.answersWith.replace('{model}', state.answersWith.model),
    state.answersWith.canChange ? guidance.changeInChat : null,
  ].filter(Boolean).join(' ')
  // After a failed greeting nobody is stuck: the app stays reachable.
  const greetingStopped = isFirstAnswer && !pending && (greetingTried || Boolean(state.status))

  // SARA starts on her own, once. A second try is the person's click.
  useEffect(() => {
    if (!isFirstAnswer) {
      if (greetingTried) setGreetingTried(false)
      return
    }
    if (greetingTried || pending || state.status || !state.greetingModel) return
    setGreetingTried(true)
    void run({ type: 'greet' })
  })

  // Signed in, Core names the model. Before the account and in the previews the chosen one is at hand.
  const chosen = state.isAdmin !== false && !isChoosingModel ? state.models?.find(model => model.id === state.selectedModelId) : undefined
  const firstAnswerId = state.turns.find(turn => turn.role === 'assistant')?.id
  const modelLine = state.connectedModel ??
    (chosen && firstAnswerId ? { label: chosen.label, beforeTurnId: firstAnswerId } : undefined)

  async function run(action: WelcomeAction) {
    if (actionInFlight.current || pending) return false
    actionInFlight.current = true
    setBusy(true)
    setFailure(null)
    try {
      await actions.run(action)
      return true
    } catch (error) {
      setFailure({ step: state.step, problem: welcomeProblem(error) })
      return false
    } finally {
      setBusy(false)
      actionInFlight.current = false
    }
  }

  return (
    <main className={styles.frame} lang={state.locale}>
      <header>
        <div className={`${styles.column} ${styles.toolbar}`}>
          {(state.canLeave || greetingStopped) && <span className={rows.out}><Button variant="ghost" disabled={pending} onClick={() => void run({ type: 'leave' })}>{text.leave}</Button></span>}
          <div className={styles.language}>
            <Select value={state.locale} disabled={pending} onValueChange={locale => void run({ type: 'set-locale', locale: resolveWelcomeLocale(locale) })}>
              <SelectTrigger size="sm" aria-label={text.language}><SelectValue /></SelectTrigger>
              <SelectContent>
                {Object.entries(welcomeLocales).map(([id, label]) => <SelectItem key={id} value={id} lang={id}>{label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>
      </header>
      <section className={styles.transcript} aria-label={text.title} aria-busy={pending}>
        <div className={`${styles.column} ${styles.content}${isGreeting ? ` ${styles.welcomeContent}` : ''}`}>
          {isGreeting || isSetupStart || isChoosingModel ? (
            <div className={styles.greeting}>
              <Avatar size="lg" src={SARA_PORTRAIT_SRC ?? undefined} decorative />
              <h1>{isGreeting ? greeting : isChoosingModel ? text.title : welcomeSetupMessages(state.locale).setupTitle}</h1>
              {isGreeting && (entryStatus ?? <p>{text.greeting}</p>)}
            </div>
          ) : <h1 className={styles.srOnly}>{text.title}</h1>}
          {showNameExchange && <WelcomeScript locale={state.locale}>{text.greeting}</WelcomeScript>}
          {storedName && <>
            <WelcomeTurnRow
              turn={{ id: 'welcome-name', role: 'user', content: storedName }}
              state={state}
              showUserInitials={showUserInitials}
            />
            {asksForModel && <WelcomeScript locale={state.locale}>{modelPrompt}</WelcomeScript>}
          </>}
          {state.turns.slice(0, cardAfter).map((turn, index) => (
            <Fragment key={turn.id}>
              {turn.id === modelLine?.beforeTurnId && <Alert tone="success" title={`${modelLine.label} · ${text.connected}`} />}
              <WelcomeTurnRow
                turn={turn}
                state={state}
                showUserInitials={showUserInitials}
                marker={isCreatingOwner && index === cardAfter - 1 ? firstModelReply : undefined}
                note={turn.id === state.answersWith?.afterTurnId ? guidanceLine : undefined}
              />
              {showNameExchange && asksForModel && turn.id === firstUserTurnId && <WelcomeScript locale={state.locale}>{modelPrompt}</WelcomeScript>}
              {turn.id === state.websiteAskedAfterTurnId && <WelcomeScript locale={state.locale}>{text.websitePrompt}</WelcomeScript>}
            </Fragment>
          ))}
          <WelcomeConnectionStatus connections={state.connections} locale={state.locale} text={text} />
          {/* Mounted before the line appears, so that screen readers hear it. */}
          <p className={styles.srOnly} role="status">{connectedProviderLine(state.locale, state.connections)}</p>
          {state.profilePhotoSaved && comesAfter('profile-photo') && <WelcomeScript locale={state.locale}>{text.photoSaved}</WelcomeScript>}
          {state.backgroundModelSaved && comesAfter('background-model') && <WelcomeScript locale={state.locale}>{text.backgroundSaved}</WelcomeScript>}
          {prompt && <WelcomeScript locale={state.locale}>{prompt}</WelcomeScript>}
          {isSetupStart && !setupFailed && <WelcomeScript locale={state.locale}>{welcomeSetupWaitingMessages[state.locale].prompt}</WelcomeScript>}
          <div className={styles.attached}>
            {isSetupStart && setupFailed && <Alert tone="warning">{setupFailed === 'retry'
              ? welcomeSetupWaitingMessages[state.locale].retry : welcomeProblemText(setupFailed, state)}</Alert>}
            {state.status === 'model-not-ready' && !state.canRetryModelDiscovery && <Alert tone="warning">{isFirstAnswer ? text.operationFailed : text.modelNotReady}</Alert>}
            {state.status === 'connection-failed' && <Alert tone="warning">{text.operationFailed}</Alert>}
            {state.status === 'budget-exhausted' && <Alert tone="warning">{welcomeProblemText('budget', state)}</Alert>}
            {!state.cardLoading && <WelcomeCard
              key={state.step}
              card={{ state, text, pending, run }}
              connect={actions.connectProvider}
              onSensitiveChange={value => setSensitiveStep(value ? state.step : null)}
            />}
            {state.step === 'website' && <div className={rows.row}>
              <span className={rows.out}><Button size="sm" variant="ghost" appearance="quiet" disabled={pending} onClick={() => void run({ type: 'skip', step: 'website' })}>{guidance.websiteSkip}</Button></span>
            </div>}
            {state.step === 'complete' && state.canLeave && <div className={rows.row}>
              <Button disabled={pending} onClick={() => void run({ type: 'leave' })}>{text.leave}</Button>
            </div>}
            {isFirstAnswer && state.status === 'ask-admin' && <Alert tone="warning">{text.askAdmin}</Alert>}
            {failure?.step === state.step && <Alert tone="danger">
              {/* A member cannot check keys or connections: only the budget has advice for them. */}
              {failure.problem && (!isFirstAnswer || failure.problem === 'budget') ? welcomeProblemText(failure.problem, state) : text.operationFailed}
            </Alert>}
            {greetingStopped && <div className={rows.row}>
              <Button onClick={() => void run({ type: 'greet', again: true })}>{text.retry}</Button>
            </div>}
          </div>
          {/* Her turn taking shape, as in the chat: a wait is never a technical sentence. */}
          {(pending || state.cardLoading) && !entryStatus && <ChatLeadIn />}
          <div className={styles.newTurns} role="log" aria-live="polite">
            {state.turns.slice(cardAfter).map(turn => <WelcomeTurnRow key={turn.id} turn={turn} state={state} showUserInitials={showUserInitials} />)}
          </div>
          <div ref={latestTurn} className={styles.tail} />
        </div>
      </section>
      {hasComposer && (
        <footer className={`${styles.column} ${styles.footer}`}>
          {/* While something is pending `run` refuses, and the message stays in the field. */}
          <ComposerBar
            key={isGreeting ? 'name' : 'chat'}
            placeholder={isGreeting ? text.nameInput : text.chatInput}
            sendLabel={text.send}
            onSubmit={content => run(isGreeting ? { type: 'set-name', name: content } : { type: 'send-message', content })}
          />
        </footer>
      )}
    </main>
  )
}
