'use client'

import { useRef, useState, type FormEvent } from 'react'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Alert, Button, Card, Input, Label, SaraIcon, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/design-system'
import { welcomeGuidance, welcomeKeyPages } from './guidance-messages'
import type { WelcomeMessages } from './messages'
import { DEFAULT_DAILY_BUDGET_USD, readBudgetUsd, type WelcomeAction, type WelcomeEffort, type WelcomeModel, type WelcomeState } from './model'
import { previewConnectionMessages } from './preview-connection-messages'
import { welcomePreviewModelText } from './preview-model-messages'
import { estimateWelcomeCombination, estimateWelcomeDailyCost, welcomeModelCostText, welcomeModelEstimateText, welcomeModelUsage, type WelcomeModelRole } from './welcome-model-costs'
import rows from './ButtonRow.module.css'
import styles from './WelcomeScreen.module.css'

export interface WelcomeCardProps {
  state: WelcomeState
  text: WelcomeMessages
  pending: boolean
  run: (action: WelcomeAction) => Promise<boolean>
}

export function WelcomePicker({ id, label, value, options, disabled, fill, onChange }: {
  id: string
  label: string
  value: string
  options: readonly { id: string; label: string }[]
  disabled?: boolean
  fill?: boolean
  onChange: (value: string) => void
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger id={id} aria-label={label} fill={fill}><SelectValue /></SelectTrigger>
      <SelectContent>
        {options.map(option => <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>)}
      </SelectContent>
    </Select>
  )
}

export function WelcomeBudget({ locale, budget, text, proposed }: { locale: WelcomeState['locale']; budget?: string; text: WelcomeMessages; proposed?: boolean }) {
  const amount = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false })
  const [draft, setDraft] = useState<{ value: string; locale: WelcomeState['locale'] }>()
  const formatted = draft?.locale === locale
    ? draft.value
    : amount.format(Number((draft && readBudgetUsd(draft.value, draft.locale)) ?? budget ?? DEFAULT_DAILY_BUDGET_USD))
  return (
    <div className={styles.field}>
      <Label htmlFor="welcome-budget">{proposed ? welcomeModelCostText(locale).proposal : text.budget}</Label>
      <Input
        id="welcome-budget"
        name="budget"
        inputMode="decimal"
        required
        value={formatted}
        onChange={event => setDraft({ value: event.target.value, locale })}
        className={styles.centred}
      />
      {proposed && <p className={styles.note}>{text.budget} · {previewConnectionMessages(locale).unknown}</p>}
    </div>
  )
}

export function WelcomeConnectModel({ state, text, pending, run }: WelcomeCardProps) {
  const providers = [...(state.providers ?? [])].sort((a, b) => a.label.localeCompare(b.label, state.locale))
  const [picked, setPicked] = useState(state.selectedProviderId)
  const [invalidBudget, setInvalidBudget] = useState(false)
  const keyInput = useRef<HTMLInputElement>(null)
  const baseUrlInput = useRef<HTMLInputElement>(null)
  const provider = providers.find(option => option.id === picked) ?? providers[0]
  const guidance = welcomeGuidance(state.locale)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!provider || pending) return
    const fields = new FormData(event.currentTarget)
    const budgetUsd = readBudgetUsd(String(fields.get('budget') ?? ''), state.locale)
    setInvalidBudget(!budgetUsd)
    if (!budgetUsd) return
    const apiKey = keyInput.current?.value || undefined
    const baseUrl = baseUrlInput.current?.value.trim() || undefined
    if (keyInput.current) keyInput.current.value = ''
    void run({
      type: 'connect-main-model',
      providerId: provider.id,
      budgetUsd,
      apiKey,
      baseUrl,
    })
  }

  return (
    <Card size="lg">
      <form className={styles.card} method="post" onSubmit={submit}>
        <div className={styles.cardHeading}><SaraIcon name="navigation.settings" decorative /><h2>{text.connectModel}</h2></div>
        {state.status === 'ask-admin' ? <Alert tone="info">{text.askAdmin}</Alert> : provider ? <>
          <div className={styles.providerBudget}>
            <div className={styles.field}>
              <Label htmlFor="welcome-provider">{text.provider}</Label>
              <div className={styles.providerPicker}><WelcomePicker id="welcome-provider" label={text.provider} value={provider.id} options={providers} disabled={pending} fill onChange={setPicked} /></div>
            </div>
            <WelcomeBudget locale={state.locale} budget={state.budgetUsd} text={text} proposed={state.budgetUnavailable} />
          </div>
          {provider.requiresKey && <div className={styles.field} key={`key-${provider.id}`}>
            <Label htmlFor="welcome-key">{text.apiKey}</Label>
            <Input ref={keyInput} id="welcome-key" type="password" autoComplete="off" required aria-describedby="welcome-key-hint" />
            <p className={styles.note} id="welcome-key-hint">{guidance.keyExplained} {text.keyHint}</p>
            {welcomeKeyPages[provider.id] && <a href={welcomeKeyPages[provider.id]} target="_blank" rel="noreferrer" className={styles.link}>
              {guidance.createKey.replace('{provider}', provider.label)}
            </a>}
          </div>}
          {provider.url === 'required' && <div className={styles.field}>
            <Label htmlFor="welcome-base-url">{text.providerUrl}</Label>
            <Input key={provider.id} ref={baseUrlInput} id="welcome-base-url" type="url" inputMode="url" required />
          </div>}
          {provider.url === 'optional' && <Accordion key={`url-${provider.id}`} type="single" collapsible>
            <AccordionItem value="provider-url">
              <AccordionTrigger>{text.optionalUrl}</AccordionTrigger>
              <AccordionContent>
                <div className={styles.field}>
                  <Label htmlFor="welcome-base-url">{text.providerUrl}</Label>
                  <Input ref={baseUrlInput} id="welcome-base-url" type="url" inputMode="url" />
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>}
          {invalidBudget && <Alert tone="danger">{text.invalidBudget}</Alert>}
          <div className={rows.row}><Button type="submit" loading={pending}>{text.checkConnection}</Button></div>
        </> : <Alert tone="warning">{text.unavailable}</Alert>}
      </form>
    </Card>
  )
}

export function WelcomeModelPrices({ model, locale, text }: { model: WelcomeModel; locale: WelcomeState['locale']; text: WelcomeMessages }) {
  const usd = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'code', maximumFractionDigits: 6 })
  return (
    <div className={styles.prices}>
      <p className={styles.note}>{text.prices}</p>
      <dl className={styles.priceFields}>
        <div><dt>{text.inputPrice}</dt><dd>{model.inputPricePerMillionUsd === null ? text.unknownPrice : usd.format(model.inputPricePerMillionUsd)}</dd></div>
        <div><dt>{text.outputPrice}</dt><dd>{model.outputPricePerMillionUsd === null ? text.unknownPrice : usd.format(model.outputPricePerMillionUsd)}</dd></div>
      </dl>
    </div>
  )
}

export function WelcomeModelCostDetails({ role, model, locale, text, costModels, showPrices = true }: {
  role: WelcomeModelRole
  model?: WelcomeModel
  locale: WelcomeState['locale']
  text: WelcomeMessages
  costModels?: WelcomeState['costModels']
  showPrices?: boolean
}) {
  const cost = welcomeModelCostText(locale)
  const labels = welcomeModelEstimateText(locale)
  const usage = welcomeModelUsage[role]
  const tokens = new Intl.NumberFormat(locale, { notation: 'compact' })
  const usd = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'code', maximumFractionDigits: 6 })
  const estimates = model ? { ...costModels, [role]: model } : costModels
  const roleEstimate = model ? estimateWelcomeDailyCost(model, usage) : null
  const combined = estimates && Object.keys(estimates).length > 1 ? estimateWelcomeCombination(estimates) : null
  const range = ({ minimum, maximum }: { minimum: number; maximum: number }) =>
    minimum === maximum ? usd.format(minimum) : `${usd.format(minimum)} – ${usd.format(maximum)}`
  return (
    <div className={styles.card}>
      {model && showPrices && <WelcomeModelPrices model={model} locale={locale} text={text} />}
      {usage?.split === 'unknown' && <p className={styles.note}>
        {cost.dailyTotal.replace('{min}', tokens.format(usage.totalTokens.minimum)).replace('{max}', tokens.format(usage.totalTokens.maximum))}
      </p>}
      {roleEstimate?.amount && <p className={styles.note}>{labels.bounds} · {range(roleEstimate.amount)}</p>}
      {usage?.split !== 'known' && <p className={styles.note}>{usage?.split === 'unknown' ? cost.missingSplit : cost.missingUsage}</p>}
      {combined?.amount && <p className={styles.note}>
        {combined.complete ? labels.total : labels.knownPart} · {range(combined.amount)}
      </p>}
      {combined && !combined.complete && <p className={styles.note}>{labels.unknownTotal}</p>}
    </div>
  )
}

export function WelcomeConfirmModel({ state, text, pending, run }: WelcomeCardProps) {
  const models = state.models ?? []
  const [picked, setPicked] = useState(state.selectedModelId ?? state.recommendedModelId)
  const [effort, setEffort] = useState<WelcomeEffort>()
  const [invalidBudget, setInvalidBudget] = useState(false)
  const [budgetDraft, setBudgetDraft] = useState(state.budgetUsd ?? DEFAULT_DAILY_BUDGET_USD)
  const [adjusting, setAdjusting] = useState('')
  const model = models.find(option => option.id === picked) ?? models[0]
  const canEditBudget = state.canEditBudget !== false
  const previewModel = state.previewWorkspaceModel ? welcomePreviewModelText(state.locale) : undefined
  const supported = model?.supportedEfforts ?? []
  const chosenEffort = effort && supported.includes(effort) ? effort : model?.recommendedEffort && supported.includes(model.recommendedEffort) ? model.recommendedEffort : supported.includes('medium') ? 'medium' : supported[0]
  const amount = new Intl.NumberFormat(state.locale, { style: 'currency', currency: 'USD', currencyDisplay: 'code' })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!model || pending) return
    if (previewModel) {
      void run({ type: 'confirm-workspace-model', modelId: model.id, effort: chosenEffort })
      return
    }
    const field = new FormData(event.currentTarget).get('budget')
    const budgetUsd = typeof field === 'string' ? readBudgetUsd(field, state.locale) : budgetDraft
    setInvalidBudget(!budgetUsd)
    if (!budgetUsd) return
    const fields = new FormData(event.currentTarget)
    void run({ type: 'confirm-main-model', modelId: model.id, effort: chosenEffort, budgetUsd,
      ...(model.missing?.context ? { contextWindow: Number(fields.get('contextWindow')) } : {}),
      ...(model.missing?.output ? { maxOutputTokens: Number(fields.get('maxOutputTokens')) } : {}) })
  }

  return (
    <Card size="lg">
      <form className={styles.card} method="post" onSubmit={submit}>
        <h2>{previewModel?.title ?? text.selectModel}</h2>
        {model ? <>
          <div className={styles.summary}>
            <div><p className={styles.note}>{model.providerLabel}</p><p className={styles.modelName}>{model.label}</p>
              <p className={styles.note}>{[chosenEffort ? text[chosenEffort] : null, model.id === state.recommendedModelId ? text.recommended : null].filter(Boolean).join(' · ')}</p>
            </div>
            {(canEditBudget || state.budgetUsd || previewModel) && <dl className={styles.summaryBudget}>
              <dt>{state.budgetUnavailable ? welcomeModelCostText(state.locale).proposal : text.budget}</dt>
              <dd>{previewModel && !state.budgetUsd ? text.unknownPrice : amount.format(Number(budgetDraft))}</dd>
              {previewModel && <><dt>{previewModel.remaining}</dt>
                <dd>{state.remainingBudgetUsd == null ? text.unknownPrice : amount.format(state.remainingBudgetUsd)}</dd></>}
            </dl>}
          </div>
          {model.missing?.tools && <p className={styles.note}>{text.testTools}</p>}
          {model.missing?.context && <div className={styles.field} key={`context-${model.id}`}>
            <Label htmlFor="welcome-context">{text.contextWindow}</Label>
            <Input id="welcome-context" name="contextWindow" type="number" min={1000} max={2000000} required />
          </div>}
          {model.missing?.output && <div className={styles.field} key={`output-${model.id}`}>
            <Label htmlFor="welcome-output">{text.maxOutputTokens}</Label>
            <Input id="welcome-output" name="maxOutputTokens" type="number" min={1} required />
          </div>}
          <WelcomeModelPrices model={model} locale={state.locale} text={text} />
          <Accordion type="single" collapsible value={adjusting} onValueChange={setAdjusting}>
            <AccordionItem value="adjust">
              <AccordionTrigger>{text.adjust}</AccordionTrigger>
              <AccordionContent>
                <div className={styles.modelFields}>
                  <div className={styles.field}>
                    <Label htmlFor="welcome-model">{text.model}</Label>
                    <WelcomePicker id="welcome-model" label={text.model} value={model.id} options={models} disabled={pending} onChange={setPicked} />
                  </div>
                  {chosenEffort && <div className={styles.field}>
                    <Label htmlFor="welcome-effort">{text.effort}</Label>
                    <WelcomePicker id="welcome-effort" label={text.effort} value={chosenEffort} options={supported.map(id => ({ id, label: text[id] }))} disabled={pending} onChange={value => setEffort(supported.find(item => item === value))} />
                  </div>}
                  {canEditBudget && <div onBlur={event => {
                    const field = event.target
                    if (!(field instanceof HTMLInputElement)) return
                    const updated = readBudgetUsd(field.value, state.locale)
                    setInvalidBudget(!updated)
                    if (updated) setBudgetDraft(updated)
                  }}>
                    <WelcomeBudget locale={state.locale} budget={budgetDraft} text={text} proposed={state.budgetUnavailable} />
                  </div>}
                </div>
                <WelcomeModelCostDetails role="main" model={model} locale={state.locale} text={text} costModels={state.costModels} showPrices={false} />
              </AccordionContent>
            </AccordionItem>
          </Accordion>
          {invalidBudget && <Alert tone="danger">{text.invalidBudget}</Alert>}
        </> : <Alert tone="warning">{previewModel?.unavailable ?? text.unavailable}</Alert>}
        {previewModel && state.previewGreetingError && <Alert tone="warning">{previewModel[state.previewGreetingError]}</Alert>}
        <div className={rows.row}>
          {canEditBudget && <span className={rows.out}><Button type="button" variant="ghost" disabled={pending} onClick={() => void run({ type: 'back-to-model-connection' })}>{text.back}</Button></span>}
          <Button type="submit" disabled={!model || invalidBudget} loading={pending}>
            {previewModel && (state.previewGreetingError || state.status === 'budget-exhausted') ? text.retry : text.confirm}
          </Button>
        </div>
      </form>
    </Card>
  )
}
