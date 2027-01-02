'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { useLocale, useTimeZone, useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  CodeBlock,
  Field,
  InfoPopover,
  OptionSelect,
  PanelCard,
  SegmentedControl,
  Skeleton,
} from '@/design-system'
import { getChatPromptPreview, type ChatPromptPreviewResult, type ChatPromptView } from '@/lib/api/process-catalog'
import { useAuth } from '@/lib/supabase/auth-context'
import { useCurrentChatTenantId } from '@/lib/chat-queries'
import styles from './chatPromptPreview.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type Tab = 'preview' | 'lastRequest'

export function ChatPromptPreview() {
  const { user } = useAuth()
  const tenant = useCurrentChatTenantId()
  if (!user || !tenant.isSuccess || tenant.isFetching || !tenant.data) return null
  const scope = `prompt-preview:${user.id}:${tenant.data}`
  return <ScopedChatPromptPreview key={scope} storageKey={scope} />
}

function ScopedChatPromptPreview({ storageKey }: { storageKey: string }) {
  const t = useTranslations('settings.processesPage.chatPromptPreview')
  const locale = useLocale()
  const timeZone = useTimeZone()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<Tab>('preview')
  const [data, setData] = useState<ChatPromptPreviewResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const requestId = useRef(0)
  const detailId = useId()
  const [restored, setRestored] = useState(false)
  const selectedRun = useRef<string | undefined>(undefined)
  const readFailed = (failure: unknown) => {
    const status = (failure as { status?: number } | null)?.status
    if (status === 401 || status === 403 || status === 404) setData(null)
    if (status === 404) selectedRun.current = undefined
    setError(true)
  }

  useEffect(() => {
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(storageKey) ?? '{}')
      setOpen(saved.open === true)
      setTab(saved.tab === 'lastRequest' ? 'lastRequest' : 'preview')
      if (typeof saved.run === 'string') selectedRun.current = saved.run
    } catch { /* Storage is optional; no prompt bytes are persisted in the browser. */ }
    setRestored(true)
  }, [storageKey])

  useEffect(() => {
    if (!restored) return
    try { window.sessionStorage.setItem(storageKey, JSON.stringify({ open, tab, run: data?.selected_run_id ?? selectedRun.current })) } catch {}
  }, [data?.selected_run_id, open, restored, storageKey, tab])

  useEffect(() => {
    if (!open) return
    let active = true
    const currentRequest = ++requestId.current
    setLoading(true)
    setError(false)
    void getChatPromptPreview({ run_id: selectedRun.current })
      .then((result) => { if (active && currentRequest === requestId.current) {
        selectedRun.current = result.selected_run_id ?? undefined
        setData(result)
      } })
      .catch((failure) => { if (active && currentRequest === requestId.current) readFailed(failure) })
      .finally(() => { if (active && currentRequest === requestId.current) setLoading(false) })
    return () => { active = false }
  }, [open])

  const selectRun = (runId: string) => {
    selectedRun.current = runId
    const currentRequest = ++requestId.current
    setLoading(true)
    setError(false)
    void getChatPromptPreview({ run_id: runId })
      .then((result) => { if (currentRequest === requestId.current) setData(result) })
      .catch((failure) => { if (currentRequest === requestId.current) readFailed(failure) })
      .finally(() => { if (currentRequest === requestId.current) setLoading(false) })
  }

  const loadMore = () => {
    if (!data?.next_cursor || loading) return
    const currentRequest = ++requestId.current
    setLoading(true)
    setError(false)
    void getChatPromptPreview({ cursor: data.next_cursor })
      .then((result) => {
        if (currentRequest !== requestId.current) return
        setData((current) => current ? {
          ...current,
          runs: [...new Map([...current.runs, ...result.runs].map(run => [run.id, run])).values()],
          next_cursor: result.next_cursor,
        } : current)
      })
      .catch((failure) => { if (currentRequest === requestId.current) readFailed(failure) })
      .finally(() => { if (currentRequest === requestId.current) setLoading(false) })
  }

  const refresh = () => {
    const currentRequest = ++requestId.current
    setLoading(true)
    setError(false)
    void getChatPromptPreview({ run_id: data?.selected_run_id ?? selectedRun.current })
      .then((result) => { if (currentRequest === requestId.current) setData(result) })
      .catch((failure) => { if (currentRequest === requestId.current) readFailed(failure) })
      .finally(() => { if (currentRequest === requestId.current) setLoading(false) })
  }

  return (
    <section className={styles.section}>
      <Button
        variant="neutral"
        size="sm"
        leadingIcon="action.show"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen((value) => !value)}
      >
        {t('open')}
      </Button>
      <div id={detailId} hidden={!open}>
        {open ? (
          <PanelCard
            as="h3"
            className={styles.panel}
            title={t('heading')}
            description={t('description')}
            actions={
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  leadingIcon="action.refresh"
                  onClick={refresh}
                  loading={loading}
                >
                  {t('refresh')}
                </Button>
                <StatusInfo data={data} loading={loading} error={error} t={t} />
              </>
            }
          >
            <SegmentedControl
              semantics="tablist"
              size="sm"
              label={t('tabsLabel')}
              value={tab}
              onValueChange={(value) => setTab(value as Tab)}
              options={[
                { value: 'preview', label: t('previewTab') },
                { value: 'lastRequest', label: t('lastRequestTab') },
              ]}
            />
            {loading && !data ? (
              <div role="status" aria-busy="true" aria-label={t('loading')} className={styles.loading}>
                <Skeleton />
                <Skeleton size="lg" />
                <Skeleton size="lg" />
              </div>
            ) : null}
            {data ? (
              <>
                {data.runs.length > 0 ? (
                  <div className={styles.runPicker}>
                    <Field
                      label={t('runLabel')}
                      controlId={`${detailId}-run`}
                      className={styles.runField}
                    >
                      <OptionSelect
                        size="sm"
                        value={data.selected_run_id ?? ''}
                        onValueChange={selectRun}
                        options={data.runs.map((run) => ({
                          value: run.id,
                          label: `${run.thread_title || t('untitledRun')} · ${formatDisplayStamp(locale, run.started_at, timeZone, { style: STAMP.medium, plain: true })}`,
                        }))}
                      />
                    </Field>
                    {data.next_cursor ? <Button variant="neutral" size="sm" onClick={loadMore} loading={loading}>{t('moreRuns')}</Button> : null}
                  </div>
                ) : null}
                {tab === 'preview' ? <ViewContent view={data.preview} t={t} /> : <ViewContent view={data.last_request} t={t} />}
              </>
            ) : null}
          </PanelCard>
        ) : null}
      </div>
    </section>
  )
}

function ViewContent({ view, t }: { view: ChatPromptView | null; t: ReturnType<typeof useTranslations> }) {
  if (!view) return null
  return (
    <div className={styles.content}>
      <dl className={styles.metrics}>
        <div><dt>{t('promptVersion')}</dt><dd><code>{view.prompt_version}</code></dd></div>
        <div><dt>{t('bytes')}</dt><dd>{view.byte_count.toLocaleString()}</dd></div>
        <div><dt>{t('messages')}</dt><dd>{view.message_count.toLocaleString()}</dd></div>
        <div><dt>{t('tools')}</dt><dd>{view.tool_count.toLocaleString()}</dd></div>
      </dl>
      {view.owner.length > 0 ? <section className={styles.subsection}>
        <h4>{t('ownerHeading')}</h4>
        {view.owner.length ? <ul className={styles.ownerList}>{view.owner.map((owner, index) => (
          <li key={`${owner.version}-${index}`}>
            <span>{t('ownerVersion', { version: owner.version })}</span>
            <span>{t('includedMd5')}</span><code>{owner.included_md5}</code>
            <span>{t(owner.active === null ? 'activeUnknown' : owner.active ? 'active' : 'inactive')}</span>
            <span>{t('ownerBytes', { count: owner.included_bytes.toLocaleString() })}</span>
          </li>
        ))}</ul> : null}
      </section> : null}
      <section className={styles.subsection}>
        <h4>{t('blocksHeading')}</h4>
        <Accordion type="multiple">{view.blocks.map((block) => (
          <AccordionItem key={`${block.position}-${block.kind}`} value={`${block.position}-${block.kind}`}>
            <AccordionTrigger aside={t('bytesValue', { count: block.bytes.toLocaleString() })}>
              {t(`block.${block.kind}`)}
            </AccordionTrigger>
            <AccordionContent>
              {block.placeholder ? <p>{t('placeholder', { kind: t(`block.${block.kind}`), count: block.bytes.toLocaleString() })}</p> : block.content !== null ? <CodeBlock label={t(`block.${block.kind}`)} maxHeight="lg" wrap>{block.content}</CodeBlock> : null}
            </AccordionContent>
          </AccordionItem>
        ))}</Accordion>
      </section>
      <section className={styles.subsection}>
        <h4>{t('requestHeading')}</h4>
        <CodeBlock label={t('requestHeading')} maxHeight="lg">{view.request_json}</CodeBlock>
      </section>
      {Object.keys(view.limits).length > 0 ? <section className={styles.subsection}>
        <h4>{t('limitsHeading')}</h4>
        <dl className={styles.limits}>{Object.entries(view.limits).map(([name, value]) => <div key={name}>
          <dt>{t.has(`limit.${name}`) ? t(`limit.${name}`) : name}</dt>
          <dd>{typeof value === 'string' && t.has(`limitValue.${value.replaceAll('.', '_')}`)
            ? t(`limitValue.${value.replaceAll('.', '_')}`) : String(value)}</dd>
        </div>)}</dl>
      </section> : null}
      {view.tools.length > 0 ? <section className={styles.subsection}><h4>{t('toolsHeading')}</h4><ul className={styles.toolList}>{view.tools.map((tool, index) => <li key={`${tool.name}-${index}`}><code>{tool.name}</code><span>{tool.description}</span></li>)}</ul></section> : null}
      {view.withheld_tools.length > 0 ? <section className={styles.subsection}><h4>{t('withheldToolsHeading')}</h4><ul className={styles.toolList}>{view.withheld_tools.map((tool, index) => <li key={`${tool.name}-${index}`}><code>{tool.name}</code><span>{tool.reason}</span></li>)}</ul></section> : null}
    </div>
  )
}

function StatusInfo({
  data,
  loading,
  error,
  t,
}: {
  data: ChatPromptPreviewResult | null
  loading: boolean
  error: boolean
  t: ReturnType<typeof useTranslations>
}) {
  const unavailable = data !== null && data.state !== 'available'
  const translatedReason = data?.reason && t.has(`reason.${data.reason}`)
    ? t(`reason.${data.reason}`)
    : null

  return (
    <InfoPopover label={t('infoLabel')}>
      <div className={styles.infoContent}>
        <p>{t('captureScope')}</p>
        {loading ? <p>{t('loading')}</p> : null}
        {error ? <p role="status">{t('loadFailed')}</p> : null}
        {unavailable && data ? <p role="status">{t(`state.${data.state}`)}</p> : null}
        {unavailable && translatedReason ? <p>{translatedReason}</p> : null}
      </div>
    </InfoPopover>
  )
}
