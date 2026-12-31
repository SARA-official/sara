'use client'

/** Create and edit Thema, milestone, Stand and order: one drawer, the same surface as "Add task". */

import { useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'

import { Button, Checkbox, Combobox, DrawerHeader, Field, Input, MobileDrawer, MultiselectList, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, SideDrawer, Textarea } from '@/design-system'
import { workApi, type SessionMode, type TopicDetail, type WorkActor, type WorkRef } from '@/lib/api/work-orders'
import { createTag, getTags } from '@/lib/api/initiatives'

import { useTaskAssigneeOptions } from '../data/use-task-assignee-options'
import { projectKeys, useProjectTags, useProjectTopics, useProjectWrite, useTopic } from '../data/use-project'
import { useIsOwner, useProject, type ProjectForm } from './ProjectContext'
import { RELEASE_CHOICES, releaseOf, ruleOf, type ReleaseChoice } from './release-rule'
import { descendantsOf, topicOptions } from './topic-options'
import styles from './project.module.css'

const NONE = 'none'
const text = (value: string) => value.trim() || null
const SESSION_MODES: readonly SessionMode[] = ['automatic', 'continue', 'new']

export function ProjectDrawer({ title, onClose, footer, children }: { title: string; onClose: () => void; footer?: ReactNode; children: ReactNode }) {
  const t = useTranslations('tasks.project')
  const navigation = useTranslations('navigation')
  const [stop, setStop] = useState('standard')
  const change = (open: boolean) => (open ? undefined : onClose())
  const body = <div className={styles.formBody}>{children}</div>
  const foot = footer ? <div className={styles.formFooter}>{footer}</div> : undefined
  const phoneBody = <div className={styles.formScroll} data-sara-scroll="" data-with-footer={footer ? '' : undefined}>{body}</div>
  return (
    <SideDrawer
      actions={<Button aria-label={t('close')} icon="action.close" iconOnly onClick={onClose} size="sm" variant="ghost" />}
      footer={foot}
      handleLabel={t('form.resize')}
      label={title}
      layer="window"
      onMinimize={onClose}
      onOpenChange={change}
      onStopChange={setStop}
      open
      phone={
        <MobileDrawer footer={foot} onOpenChange={change} open requestedPoint="full" resizeLabel={t('form.resize')} title={title}
          header={<DrawerHeader title={title} closeLabel={t('close')} onClose={onClose} />}
          edgeToEdge={!footer}
          pointLabels={{ compact: navigation('chatFooter.sizeCompact'), half: navigation('chatFooter.sizeHalf'), full: navigation('chatFooter.sizeFull') }}>
          {phoneBody}
        </MobileDrawer>
      }
      phoneBreakpoint={768}
      stop={stop}
      stops={(room) => [{ id: 'standard', width: Math.min(640, room) }, { id: 'full', width: room }]}
      title={title}
      windowScrim="always"
    >
      {body}
    </SideDrawer>
  )
}

/** `employees`: only they can be chosen; `none` names what counts without a choice, `also` one more choice. */
export function PersonField({ value, onChange, label, employees = false, none, also }: { value: string; onChange: (value: string) => void; label: string; employees?: boolean; none?: string; also?: { value: string; label: string } }) {
  const t = useTranslations('tasks.project')
  const people = useTaskAssigneeOptions()
  return (
    <Field label={label}>
      <Select onValueChange={onChange} value={value}>
        <SelectTrigger aria-label={label} fill><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>{none ?? t('nobody')}</SelectItem>
          {also ? <SelectItem value={also.value}>{also.label}</SelectItem> : null}
          {(people.data ?? []).filter((option) => !option.isTest && (!employees || option.kind === 'agent')).map((option) => <SelectItem key={option.id} value={`${option.kind}:${option.id}`}>{option.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </Field>
  )
}
export const actorValue = (actor: WorkActor | null | undefined) => (actor ? `${actor.kind === 'person' ? 'user' : 'agent'}:${actor.id}` : NONE)
export const actorOf = (value: string): Pick<WorkActor, 'kind' | 'id'> | null => {
  const [kind, id] = value.split(':')
  return id ? { kind: kind === 'user' ? 'person' : 'employee', id } : null
}

export function TopicPicker({ value, onChange, label, exclude }: { value: string | null; onChange: (value: string | null) => void; label: string; exclude?: string }) {
  const t = useTranslations('tasks.project')
  const { project } = useProject()
  const topics = useProjectTopics(project.id)
  const hidden = exclude ? descendantsOf(topics.data ?? [], exclude) : []
  return (
    <Combobox emptyMessage={t('noMatch')} label={label} onValueChange={onChange} options={topicOptions(topics.data ?? []).filter((option) => !hidden.includes(option.value))}
      placeholder={t('form.pick')} searchLabel={t('search')} searchPlaceholder={t('search')} value={value} />
  )
}

/** The workspace's tags; a word that is no tag yet can be made one here. */
export function TagPicker({ known = [], value, onChange }: { known?: readonly WorkRef[]; value: readonly string[]; onChange: (value: string[]) => void }) {
  const t = useTranslations('tasks.project')
  const tags = useProjectTags()
  const client = useQueryClient()
  const write = useProjectWrite()
  const [name, setName] = useState('')
  const all = new Map([...known, ...(tags.data ?? [])].map((tag) => [tag.id, tag.name]))
  const typed = name.trim()
  const exists = [...all.values()].some((entry) => entry.toLowerCase() === typed.toLowerCase())
  const add = () => write.mutate(async () => {
    await createTag({ name: typed })
    /* The route answers without the new id, so the list says which tag it became. */
    const created = (await getTags()).find((tag) => tag.name === typed)
    await client.invalidateQueries({ queryKey: projectKeys.tags })
    setName('')
    if (created) onChange([...value, created.id])
  })
  return (
    <div className={styles.form}>
      {all.size > 0 ? <MultiselectList density="compact" emptyMessage={t('noMatch')} label={t('topicPage.tags')} onValueChange={onChange} options={[...all].map(([id, label]) => ({ value: id, label }))} searchLabel={t('search')} searchPlaceholder={t('search')} value={value} /> : null}
      <div className={styles.tagAdd}>
        <Input aria-label={t('form.newTag')} onChange={(event) => setName(event.target.value)} placeholder={t('form.newTag')} value={name} />
        <Button disabled={!typed || exists || write.isPending} onClick={add} variant="secondary">{t('add')}</Button>
      </div>
    </div>
  )
}

/** Beside the employees: the owner accepts himself. */
const OWNER = 'owner'
type Close = { onClose: () => void }

function useSave(onClose: () => void) {
  const write = useProjectWrite()
  /* A second tap before the first answer must not write a second time: the pending flag only follows after a render. */
  const running = useRef(false)
  const save = (command: () => Promise<unknown>) => {
    if (running.current) return
    running.current = true
    write.mutate(command, { onSuccess: onClose, onSettled: () => { running.current = false } })
  }
  return { busy: write.isPending, save }
}
function Buttons({ onClose, onSave, disabled }: Close & { onSave: () => void; disabled: boolean }) {
  const t = useTranslations('tasks.project')
  return (
    <>
      <Button onClick={onClose} variant="neutral">{t('cancel')}</Button>
      <Button disabled={disabled} onClick={onSave}>{t('save')}</Button>
    </>
  )
}

function TopicForm({ detail, parentId, onClose }: Close & { detail?: TopicDetail; parentId?: string }) {
  const t = useTranslations('tasks.project')
  const { project, go } = useProject()
  const { busy, save } = useSave(onClose)
  const topic = detail?.topic
  const mainParent = detail?.places.find((place) => place.isMain)?.parent.id ?? null
  const [name, setName] = useState(topic?.name ?? '')
  const [label, setLabel] = useState(topic?.label ?? '')
  const [goal, setGoal] = useState(topic?.goal ?? '')
  const [description, setDescription] = useState(topic?.description ?? '')
  const [parent, setParent] = useState<string | null>(mainParent ?? parentId ?? null)
  const [responsible, setResponsible] = useState(actorValue(topic?.responsible))
  const [tags, setTags] = useState<string[]>(topic?.tags.map((tag) => tag.id) ?? [])
  /* Who accepts and whether the owner still releases it are his to say; nobody else sends them. */
  const own = useIsOwner()
  const [acceptor, setAcceptor] = useState(topic?.acceptorRule.own === 'owner' ? OWNER : topic?.acceptorRule.own === 'employee' ? actorValue(topic.acceptor) : NONE)
  const [release, setRelease] = useState<ReleaseChoice>(releaseOf(topic?.releaseRule.own))
  const submit = () =>
    save(async () => {
      const fields = { name: name.trim(), label: text(label), goal: text(goal), description: text(description), responsible: actorOf(responsible),
        ...(own ? { acceptorAgentId: actorOf(acceptor)?.id ?? null, ownerAccepts: acceptor === OWNER, ownerRelease: ruleOf(release) } : {}) }
      if (!topic || !detail) {
        const created = await workApi.createTopic(project.id, { ...fields, parentId: parent })
        go({ view: 'topic', topicId: created.topic.id })
        return
      }
      await workApi.updateTopic(topic.id, { rowVersion: topic.rowVersion, ...fields, tags, ...(parent === mainParent ? {} : { parentId: parent }) })
    })
  return (
    <ProjectDrawer footer={<Buttons disabled={busy || !name.trim()} onClose={onClose} onSave={submit} />} onClose={onClose} title={t(topic ? 'form.editTopic' : parentId ? 'addSubtopic' : 'addTopic')}>
      <div className={styles.form}>
        <Field label={t('form.name')}><Input autoFocus={!topic} onChange={(event) => setName(event.target.value)} value={name} /></Field>
        <Field description={t('form.parentHint')} label={t('form.parent')}><TopicPicker exclude={topic?.id} label={t('form.parent')} onChange={setParent} value={parent} /></Field>
        {parent ? <div><Button appearance="link" onClick={() => setParent(null)} size="sm" variant="ghost">{t('form.toTop')}</Button></div> : null}
        <Field description={t('form.labelHint')} label={t('form.label')}><Input onChange={(event) => setLabel(event.target.value)} value={label} /></Field>
        <Field label={t('topicPage.goal')}><Textarea onChange={(event) => setGoal(event.target.value)} rows={3} value={goal} /></Field>
        <Field label={t('form.description')}><Textarea onChange={(event) => setDescription(event.target.value)} rows={4} value={description} /></Field>
        <PersonField label={t('topicPage.responsible')} onChange={setResponsible} value={responsible} />
        {own ? <PersonField also={{ value: OWNER, label: project.owner.name }} employees label={t('topicPage.acceptor')} none={t('releaseRule.inherit')} onChange={setAcceptor} value={acceptor} /> : null}
        {own ? (
          <Field description={t('releaseRule.hint')} label={t('releaseRule.label')}>
            <Select onValueChange={(next) => setRelease(next as ReleaseChoice)} value={release}>
              <SelectTrigger aria-label={t('releaseRule.label')} fill><SelectValue /></SelectTrigger>
              <SelectContent>{RELEASE_CHOICES.map((choice) => <SelectItem key={choice} value={choice}>{t(`releaseRule.${choice}`)}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
        ) : null}
        {topic ? <TagPicker known={topic.tags} onChange={setTags} value={tags} /> : null}
      </div>
    </ProjectDrawer>
  )
}

function TopicEditForm({ topicId, onClose }: Close & { topicId: string }) {
  const detail = useTopic(topicId).data
  return detail ? <TopicForm detail={detail} onClose={onClose} /> : null
}

function MilestoneForm({ form, onClose }: Close & { form: Extract<ProjectForm, { kind: 'milestone' }> }) {
  const t = useTranslations('tasks.project')
  const { project } = useProject()
  const { busy, save } = useSave(onClose)
  const milestone = form.milestone
  const [title, setTitle] = useState(milestone?.title ?? '')
  const [topicId, setTopicId] = useState<string | null>(milestone?.topic?.id ?? form.topicId)
  const [target, setTarget] = useState(milestone?.target ?? '')
  const [current, setCurrent] = useState(milestone?.current ?? '')
  const [description, setDescription] = useState(milestone?.description ?? '')
  const [dueDate, setDueDate] = useState(milestone?.dueDate?.slice(0, 10) ?? '')
  const dateValid = !dueDate || /^\d{4}-\d{2}-\d{2}$/u.test(dueDate)
  const submit = () => {
    if (!topicId) return
    const input = { title: title.trim(), topicId, target: text(target), current: text(current), description: text(description), dueDate: dueDate || null }
    save(() => (milestone ? workApi.updateMilestone(milestone.id, input) : workApi.createMilestone(project.id, input)))
  }
  return (
    <ProjectDrawer footer={<Buttons disabled={busy || !title.trim() || !topicId || !dateValid} onClose={onClose} onSave={submit} />} onClose={onClose} title={t(milestone ? 'form.editMilestone' : 'addMilestone')}>
      <div className={styles.form}>
        <Field label={t('form.title')}><Input autoFocus={!milestone} onChange={(event) => setTitle(event.target.value)} value={title} /></Field>
        <Field description={t('form.targetHint')} label={t('ms.target')}><Input onChange={(event) => setTarget(event.target.value)} value={target} /></Field>
        <Field description={t('form.currentHint')} label={t('ms.current')}><Input onChange={(event) => setCurrent(event.target.value)} value={current} /></Field>
        <Field label={t('topic')}><TopicPicker label={t('topic')} onChange={setTopicId} value={topicId} /></Field>
        <Field label={t('form.description')}><Textarea onChange={(event) => setDescription(event.target.value)} rows={3} value={description} /></Field>
        <Field label={t('form.dueDate')}><Input invalid={!dateValid} onChange={(event) => setDueDate(event.target.value)} type="date" value={dueDate} /></Field>
      </div>
    </ProjectDrawer>
  )
}

function StandForm({ form, onClose }: Close & { form: Extract<ProjectForm, { kind: 'stand' }> }) {
  const t = useTranslations('tasks.project')
  const { busy, save } = useSave(onClose)
  const [body, setBody] = useState(form.body)
  return (
    <ProjectDrawer footer={<Buttons disabled={busy || !body.trim() || body.trim() === form.body.trim()} onClose={onClose} onSave={() => save(() => workApi.writeStand(form.topicId, body.trim(), form.version))} />} onClose={onClose} title={t('stand.write')}>
      <div className={styles.form}>
        <Field label={t('stand.label')}><Textarea autoFocus onChange={(event) => setBody(event.target.value)} rows={12} value={body} /></Field>
      </div>
    </ProjectDrawer>
  )
}

export function MilestoneSelect({ topicId, value, onChange }: { topicId: string; value: string | null; onChange: (value: string | null) => void }) {
  const t = useTranslations('tasks.project')
  const milestones = useTopic(topicId).data?.milestones ?? []
  return (
    <Select onValueChange={(next) => onChange(next === NONE ? null : next)} value={value ?? NONE}>
      <SelectTrigger fill><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value={NONE}>{t('none')}</SelectItem>
        {milestones.map((milestone) => <SelectItem key={milestone.id} value={milestone.id}>{milestone.title}</SelectItem>)}
      </SelectContent>
    </Select>
  )
}

function OrderForm({ form, onClose }: Close & { form: Extract<ProjectForm, { kind: 'order' }> }) {
  const t = useTranslations('tasks.project')
  const { project, openOrder } = useProject()
  const { busy, save } = useSave(onClose)
  const [title, setTitle] = useState('')
  const [topicId, setTopicId] = useState<string | null>(form.topicId ?? null)
  const [milestoneId, setMilestoneId] = useState<string | null>(form.milestoneId ?? null)
  const [why, setWhy] = useState('')
  const [what, setWhat] = useState('')
  const [how, setHow] = useState('')
  const [checks, setChecks] = useState('')
  const [assignee, setAssignee] = useState(NONE)
  const [sessionMode, setSessionMode] = useState<SessionMode>('automatic')
  const [incident, setIncident] = useState(false)
  const [toInbox, setToInbox] = useState(form.toInbox ?? false)
  const submit = () =>
    save(async () => {
      const created = await workApi.createOrder(project.id, {
        title: title.trim(), topicId, milestoneId, why: text(why), what: text(what), how: text(how), incident, toInbox, sessionMode,
        checks: checks.split('\n').map((line) => line.trim()).filter(Boolean), assignee: actorOf(assignee),
      })
      openOrder(created.order.id)
    })
  return (
    <ProjectDrawer footer={<Buttons disabled={busy || !title.trim()} onClose={onClose} onSave={submit} />} onClose={onClose} title={t('addOrder')}>
      <div className={styles.form}>
        <Field label={t('form.title')}><Input autoFocus onChange={(event) => setTitle(event.target.value)} value={title} /></Field>
        <Field label={t('topic')}><TopicPicker label={t('topic')} onChange={(next) => { setTopicId(next); setMilestoneId(null) }} value={topicId} /></Field>
        {topicId ? <Field label={t('milestone')}><MilestoneSelect onChange={setMilestoneId} topicId={topicId} value={milestoneId} /></Field> : null}
        <Field label={t('order.why')}><Textarea onChange={(event) => setWhy(event.target.value)} rows={2} value={why} /></Field>
        <Field label={t('order.what')}><Textarea onChange={(event) => setWhat(event.target.value)} rows={3} value={what} /></Field>
        <Field label={t('order.how')}><Textarea onChange={(event) => setHow(event.target.value)} rows={2} value={how} /></Field>
        <Field description={t('form.checksHint')} label={t('form.checks')}><Textarea onChange={(event) => setChecks(event.target.value)} rows={3} value={checks} /></Field>
        <PersonField label={t('order.assignee')} onChange={setAssignee} value={assignee} />
        <Field description={t(`order.sessionHint.${sessionMode}`)} label={t('order.session')}>
          <Select onValueChange={(next) => setSessionMode(next as SessionMode)} value={sessionMode}>
            <SelectTrigger fill><SelectValue /></SelectTrigger>
            <SelectContent>{SESSION_MODES.map((mode) => <SelectItem key={mode} value={mode}>{t(`order.sessionMode.${mode}`)}</SelectItem>)}</SelectContent>
          </Select>
        </Field>
        <label className={styles.checkRow}><Checkbox checked={incident} onCheckedChange={(next) => setIncident(next === true)} />{t('form.incident')}</label>
        <label className={styles.checkRow}><Checkbox checked={toInbox} onCheckedChange={(next) => setToInbox(next === true)} />{t('form.toInbox')}</label>
      </div>
    </ProjectDrawer>
  )
}

export function ProjectForms({ form, onClose }: Close & { form: ProjectForm | null }) {
  if (!form) return null
  if (form.kind === 'topic') return form.topicId ? <TopicEditForm key={form.topicId} onClose={onClose} topicId={form.topicId} /> : <TopicForm onClose={onClose} parentId={form.parentId} />
  if (form.kind === 'milestone') return <MilestoneForm form={form} onClose={onClose} />
  if (form.kind === 'stand') return <StandForm form={form} onClose={onClose} />
  return <OrderForm form={form} onClose={onClose} />
}
