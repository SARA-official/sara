'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'

import { authFetch } from '@/lib/auth-utils'
import {
  Alert,
  Button,
  Card,
  CodeBlock,
  Field,
  Input,
  PanelCard,
  SearchField,
  SectionHeading,
  StateNotice,
  Textarea,
} from '@/design-system'
import styles from '../employees.module.css'
import { getInitiatives, type Initiative } from '@/lib/api/initiatives'

type PromptBuilderBlockKind = 'headline' | 'section' | 'label' | 'snippet' | 'free_text'

type PromptBuilderBlock = {
  id: string
  kind: PromptBuilderBlockKind
  title: string
  text: string
}

type PromptBuilderLibraryItem = {
  key: string
  kind: PromptBuilderBlockKind
  title: string
  description: string
  text: string
}

type UserProfileLite = {
  display_name?: string | null
  first_name?: string | null
  last_name?: string | null
  title_before?: string | null
  title_after?: string | null
  timezone?: string | null
  language?: string | null
  base_communication_tone?: string | null
}

type RuntimePreviewResponse = {
  resolved: {
    hat_prompt_injection: string | null
    hat_agent_overlay: string | null
  }
}

type InitiativeAiRecord = {
  id: string
  hat_id: string
  name: string
  code: string | null
  definition: string | null
  status: Initiative['status']
  type: Initiative['type']
  start_date: string | null
  target_date: string | null
  budget_planned: string | null
  resource_alloc_pct: string | null
  owner_contact_id: string | null
  lead_agent_id: string | null
}

type InitiativePromptContext = {
  ai_data: {
    hat_id: string | null
    count: number
    initiatives: InitiativeAiRecord[]
  }
  all_data: {
    hat_id: string | null
    count: number
    initiatives: Initiative[]
  }
}

interface PromptBuilderTabProps {
  agent: {
    id: string
    name?: string | null
    display_name?: string | null
    role?: string | null
    role_name?: string | null
    prompt_fragment?: string | null
  }
}

const PROMPT_BUILDER_LIBRARY: PromptBuilderLibraryItem[] = [
  {
    key: 'system-headline',
    kind: 'headline',
    title: 'System Prompt',
    description: 'Main system wrapper',
    text: 'SYSTEM:\n<system>',
  },
  {
    key: 'identity',
    kind: 'section',
    title: 'Identity',
    description: 'Identity section with dynamic values',
    text: `<identity>
name: "{{employee.display_name}}"
role: "{{employee.role_name}}"
tenant_scope: "single_hat_only"
</identity>`,
  },
  {
    key: 'operating-boundary',
    kind: 'section',
    title: 'Operating Boundary',
    description: 'Hard runtime boundaries',
    text: `<operating-boundary>
- runtime_context = authoritative state
- no invention of data
- no tool execution
- propose intents only
- respect policy_snapshot
- ask clarification only when required data is missing
</operating-boundary>`,
  },
  {
    key: 'style-rules',
    kind: 'section',
    title: 'Style Rules',
    description: 'Voice and style controls',
    text: `<style-rules>
- primary voice = {{profile.base_communication_tone}}
- language = {{profile.language}}
- timezone = {{profile.timezone}}
- no signature unless provided
</style-rules>`,
  },
  {
    key: 'decision-logic',
    kind: 'section',
    title: 'Decision Logic',
    description: 'Goal + constraints alignment',
    text: `<decision-logic>
- align with hat.goals
- respect hat.constraints
- preserve momentum
- avoid approval-required commitments
</decision-logic>`,
  },
  {
    key: 'output-contract',
    kind: 'section',
    title: 'Output Contract',
    description: 'Single JSON contract',
    text: `<output-contract>
Return ONE JSON object only.
{
  "analysis": { "situation": "string", "objective": "string", "risks": ["string"], "strategy": "string" },
  "draft_reply": { "subject": "string", "body": "string" },
  "proposed_actions": [{ "type": "coreengine_intent", "intent": "string", "payload": {}, "reason": "string", "risk": "low|medium|high" }],
  "questions": ["string"]
}
</output-contract>`,
  },
  {
    key: 'user-headline',
    kind: 'headline',
    title: 'User Prompt',
    description: 'Main user wrapper',
    text: 'USER:\n<user>',
  },
  {
    key: 'runtime-context',
    kind: 'section',
    title: 'Runtime Context',
    description: 'Dynamic runtime context root',
    text: `<runtime_context>
{
  "boss": {
    "name": "{{profile.display_name}}",
    "timezone": "{{profile.timezone}}",
    "language": "{{profile.language}}"
  },
  "hat": {
    "hat_name": "{{hat.name}}",
    "goals": {{hat.goals}},
    "constraints": {{hat.constraints}}
  },
  "employee": {
    "name": "{{employee.display_name}}",
    "role": "{{employee.role_name}}"
  }
}
</runtime_context>`,
  },
  {
    key: 'task',
    kind: 'section',
    title: 'Task',
    description: 'Task instructions slot',
    text: '<task>\n<PLACEHOLDER_FOR_OBJECTIVE_AND_CONSTRAINTS>\n</task>',
  },
  {
    key: 'input',
    kind: 'section',
    title: 'Input',
    description: 'Input payload wrapper',
    text: `<input>
<channel><email|slack|event|other></channel>
<message><RAW_MESSAGE_PLACEHOLDER></message>
</input>
</user>`,
  },
  {
    key: 'my-profile-label',
    kind: 'label',
    title: 'My Profile Snippet',
    description: 'Inject core profile fields',
    text: 'profile = {{profile.display_name}} | {{profile.language}} | {{profile.base_communication_tone}}',
  },
  {
    key: 'hat-goals-label',
    kind: 'label',
    title: 'Hat Goals Snippet',
    description: 'Inject hat goals only',
    text: 'hat.goals = {{hat.goals}}',
  },
  {
    key: 'initiatives-ai-json',
    kind: 'section',
    title: 'Initiatives AI-Data JSON',
    description: 'Structured initiative context for AI employees (active hat)',
    text: `<initiatives_ai_data_json>
{{initiatives.ai_data_json}}
</initiatives_ai_data_json>`,
  },
  {
    key: 'initiatives-all-json',
    kind: 'section',
    title: 'Initiatives Full JSON',
    description: 'Complete initiative rows for the active hat',
    text: `<initiatives_all_data_json>
{{initiatives.all_data_json}}
</initiatives_all_data_json>`,
  },
]

function promptBlockId(): string {
  return `pb-${Math.random().toString(36).slice(2, 10)}`
}

function buildSaraDefaultPromptBlocks(): PromptBuilderBlock[] {
  const keys = [
    'system-headline',
    'identity',
    'operating-boundary',
    'style-rules',
    'decision-logic',
    'output-contract',
    'user-headline',
    'runtime-context',
    'task',
    'input',
  ]

  return keys
    .map((key) => PROMPT_BUILDER_LIBRARY.find((item) => item.key === key))
    .filter((item): item is PromptBuilderLibraryItem => Boolean(item))
    .map((item) => ({
      id: promptBlockId(),
      kind: item.kind,
      title: item.title,
      text: item.text,
    }))
}

function toRoleLabel(value: string): string {
  return value
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .split(' ')
    .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(' ')
}

export function PromptBuilderTab({ agent }: PromptBuilderTabProps) {
  const ta = useTranslations('common.actions')
  const [activeHatId, setActiveHatId] = useState<string | null>(null)
  const [userProfile, setUserProfile] = useState<UserProfileLite | null>(null)
  const [resolved, setResolved] = useState<RuntimePreviewResponse | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saveSuccess, setSaveSuccess] = useState(false)
  const [blocks, setBlocks] = useState<PromptBuilderBlock[]>([])
  const [search, setSearch] = useState('')
  const [dragLibraryKey, setDragLibraryKey] = useState<string | null>(null)
  const [systemPromptDraft, setSystemPromptDraft] = useState(agent.prompt_fragment || '')
  const [initiativeContext, setInitiativeContext] = useState<InitiativePromptContext>({
    ai_data: {
      hat_id: null,
      count: 0,
      initiatives: [],
    },
    all_data: {
      hat_id: null,
      count: 0,
      initiatives: [],
    },
  })

  useEffect(() => {
    const isSara = (agent.display_name || agent.name || '').toLowerCase().includes('sara')
    setBlocks(
      isSara
        ? buildSaraDefaultPromptBlocks()
        : [
            {
              id: promptBlockId(),
              kind: 'free_text',
              title: 'System Core Prompt',
              text: agent.prompt_fragment || '',
            },
          ]
    )
    setSystemPromptDraft(agent.prompt_fragment || '')
  }, [agent.id, agent.display_name, agent.name, agent.prompt_fragment])

  useEffect(() => {
    const loadUserProfile = async () => {
      try {
        const response = await authFetch('/api/user/profile', { cache: 'no-store' })
        const payload = await response.json().catch(() => null)
        const profile = payload?.data
        if (!response.ok || !profile || typeof profile !== 'object') {
          setUserProfile(null)
          return
        }
        setUserProfile(profile as UserProfileLite)
      } catch {
        setUserProfile(null)
      }
    }

    void loadUserProfile()
  }, [])

  useEffect(() => {
    setActiveHatId(localStorage.getItem('sara_active_hat_id'))
  }, [])

  useEffect(() => {
    const loadResolved = async () => {
      try {
        const hatId = activeHatId
        const query = hatId ? `?hatId=${encodeURIComponent(hatId)}` : ''
        const response = await authFetch(
          `/api/employees/${encodeURIComponent(agent.id)}/resolved${query}`,
          {
            cache: 'no-store',
          }
        )
        const payload = await response.json().catch(() => null)
        if (!response.ok) {
          setResolved(null)
          return
        }
        setResolved(payload)
      } catch {
        setResolved(null)
      }
    }

    void loadResolved()
  }, [agent.id, activeHatId])

  useEffect(() => {
    const loadInitiatives = async () => {
      if (!activeHatId) {
        setInitiativeContext({
          ai_data: { hat_id: null, count: 0, initiatives: [] },
          all_data: { hat_id: null, count: 0, initiatives: [] },
        })
        return
      }

      try {
        const initiatives = await getInitiatives({ hat_id: activeHatId, limit: 100 })
        const aiInitiatives: InitiativeAiRecord[] = initiatives.map((item) => ({
          id: item.id,
          hat_id: item.hat_id,
          name: item.name,
          code: item.code,
          definition: item.definition,
          status: item.status,
          type: item.type,
          start_date: item.start_date,
          target_date: item.target_date || item.end_date,
          budget_planned: item.budget_planned,
          resource_alloc_pct: item.resource_alloc_pct,
          owner_contact_id: item.owner_contact_id,
          lead_agent_id: item.lead_agent_id,
        }))

        setInitiativeContext({
          ai_data: {
            hat_id: activeHatId,
            count: aiInitiatives.length,
            initiatives: aiInitiatives,
          },
          all_data: {
            hat_id: activeHatId,
            count: initiatives.length,
            initiatives,
          },
        })
      } catch {
        setInitiativeContext({
          ai_data: { hat_id: activeHatId, count: 0, initiatives: [] },
          all_data: { hat_id: activeHatId, count: 0, initiatives: [] },
        })
      }
    }

    void loadInitiatives()
  }, [activeHatId])

  const filteredLibrary = useMemo(() => {
    const term = search.trim().toLowerCase()
    if (!term) return PROMPT_BUILDER_LIBRARY
    return PROMPT_BUILDER_LIBRARY.filter((item) =>
      [item.title, item.description, item.text].some((entry) => entry.toLowerCase().includes(term))
    )
  }, [search])

  const contextValues = useMemo(() => {
    const goalsRaw = resolved?.resolved.hat_prompt_injection || '[]'
    const safeGoals = goalsRaw.trim().length > 0 ? JSON.stringify(goalsRaw) : '[]'

    return {
      'employee.display_name': agent.display_name || agent.name || 'Sara',
      'employee.role_name':
        agent.role_name || (agent.role ? toRoleLabel(agent.role) : 'AI Employee'),
      'hat.name': activeHatId || '',
      'hat.goals': safeGoals,
      'hat.constraints': JSON.stringify(resolved?.resolved.hat_agent_overlay || null),
      'profile.display_name':
        userProfile?.display_name ||
        [
          userProfile?.title_before,
          userProfile?.first_name,
          userProfile?.last_name,
          userProfile?.title_after,
        ]
          .filter(Boolean)
          .join(' ')
          .trim() ||
        '',
      'profile.timezone': userProfile?.timezone || 'UTC',
      'profile.language': userProfile?.language || 'en',
      'profile.base_communication_tone':
        userProfile?.base_communication_tone || 'Direct / Analytical',
      'initiatives.ai_data_json': JSON.stringify(initiativeContext.ai_data, null, 2),
      'initiatives.all_data_json': JSON.stringify(initiativeContext.all_data, null, 2),
    } as Record<string, string>
  }, [agent, activeHatId, resolved, userProfile, initiativeContext])

  const assembledPrompt = useMemo(() => {
    const replaceTokens = (text: string): string => {
      return text.replace(/\{\{([^}]+)\}\}/g, (_match, rawKey: string) => {
        const key = rawKey.trim()
        return contextValues[key] ?? ''
      })
    }

    return blocks
      .map((block) => replaceTokens(block.text))
      .filter((line) => line.trim().length > 0)
      .join('\n\n')
  }, [blocks, contextValues])

  const moveBlock = (index: number, direction: -1 | 1) => {
    setBlocks((prev) => {
      const nextIndex = index + direction
      if (nextIndex < 0 || nextIndex >= prev.length) return prev
      const cloned = [...prev]
      const [picked] = cloned.splice(index, 1)
      cloned.splice(nextIndex, 0, picked)
      return cloned
    })
  }

  const addFromLibrary = (item: PromptBuilderLibraryItem) => {
    setBlocks((prev) => [
      ...prev,
      { id: promptBlockId(), kind: item.kind, title: item.title, text: item.text },
    ])
  }

  const saveSystemPrompt = async () => {
    setIsSaving(true)
    setSaveSuccess(false)
    setError(null)
    try {
      const response = await authFetch(`/api/employees/${encodeURIComponent(agent.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt_fragment: systemPromptDraft.trim() || null }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(payload?.error || payload?.message || 'Failed to save system prompt')
      }
      setSaveSuccess(true)
      setTimeout(() => setSaveSuccess(false), 1500)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save system prompt')
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <div className="space-y-4">
      {error ? <Alert tone="danger" icon="status.error" description={error} /> : null}

      <PanelCard
        as="h3"
        size="lg"
        title="Prompt builder"
        description="Build and save this employee prompt with dynamic Hat + My Profile snippets."
        actions={
          <>
            <Button
              size="sm"
              variant="neutral"
              onClick={() => setBlocks(buildSaraDefaultPromptBlocks())}
            >
              Reset Sara Template
            </Button>
            <Button
              size="sm"
              variant="neutral"
              onClick={() => setSystemPromptDraft(assembledPrompt)}
            >
              Apply To Editor
            </Button>
            <Button size="sm" onClick={saveSystemPrompt} loading={isSaving}>
              Save Prompt
            </Button>
          </>
        }
      >
        <div className={styles.builder}>
          <div className="space-y-3">
            <SectionHeading as="h3" title="Block Library" />
            <SearchField
              value={search}
              onChange={setSearch}
              clearLabel={ta('clearSearch')}
              placeholder="Search snippets or sections"
              aria-label="Search snippets or sections"
            />
            <div className={styles.libraryList}>
              {filteredLibrary.map((item) => (
                <div
                  key={item.key}
                  draggable
                  onDragStart={() => setDragLibraryKey(item.key)}
                  className={styles.libraryItem}
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium">{item.title}</p>
                    <Button size="xs" variant="neutral" onClick={() => addFromLibrary(item)}>
                      Add
                    </Button>
                  </div>
                  <p className={styles.quiet}>{item.description}</p>
                </div>
              ))}
            </div>
            <Button
              size="sm"
              variant="neutral"
              className="w-full"
              onClick={() =>
                setBlocks((prev) => [
                  ...prev,
                  { id: promptBlockId(), kind: 'free_text', title: 'Free Text', text: '' },
                ])
              }
            >
              Add Free Text Block
            </Button>
          </div>

          <div className="space-y-4">
            <div
              onDragOver={(event) => event.preventDefault()}
              onDrop={() => {
                if (!dragLibraryKey) return
                const item = PROMPT_BUILDER_LIBRARY.find((entry) => entry.key === dragLibraryKey)
                if (item) addFromLibrary(item)
                setDragLibraryKey(null)
              }}
              className={styles.dropZone}
            >
              <SectionHeading as="h3" title="Vertical Prompt Blocks" />
              {blocks.map((block, index) => (
                <Card key={block.id} size="sm" className="space-y-2">
                  <div className={styles.blockHead}>
                    <Input
                      size="sm"
                      aria-label="Title"
                      value={block.title}
                      onChange={(event) =>
                        setBlocks((prev) =>
                          prev.map((entry) =>
                            entry.id === block.id ? { ...entry, title: event.target.value } : entry
                          )
                        )
                      }
                    />
                    <div className={styles.blockActions}>
                      <Button size="sm" variant="ghost" onClick={() => moveBlock(index, -1)}>
                        Up
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => moveBlock(index, 1)}>
                        Down
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        tone="alert"
                        onClick={() =>
                          setBlocks((prev) => prev.filter((entry) => entry.id !== block.id))
                        }
                      >
                        Remove
                      </Button>
                    </div>
                  </div>
                  <Textarea
                    typography="code"
                    aria-label={block.title || 'Text'}
                    rows={block.kind === 'snippet' || block.kind === 'label' ? 2 : 6}
                    value={block.text}
                    onChange={(event) =>
                      setBlocks((prev) =>
                        prev.map((entry) =>
                          entry.id === block.id ? { ...entry, text: event.target.value } : entry
                        )
                      )
                    }
                  />
                </Card>
              ))}
              {!blocks.length ? (
                <StateNotice
                  kind="empty"
                  message="Drag snippets from the left side or add a free-text block."
                />
              ) : null}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <SectionHeading as="h3" title="Assembled Prompt Preview" />
                <Button
                  size="xs"
                  variant="neutral"
                  leadingIcon="action.copy"
                  onClick={() => void navigator.clipboard.writeText(assembledPrompt)}
                >
                  Copy
                </Button>
              </div>
              <CodeBlock label="Assembled Prompt Preview" maxHeight="sm" wrap>
                {assembledPrompt || '(No blocks yet)'}
              </CodeBlock>
              <p className={styles.quiet}>
                Dynamic tokens: {`{{profile.*}}`} {`{{hat.*}}`} {`{{employee.*}}`}{' '}
                {`{{initiatives.*}}`}
              </p>
            </div>

            <div className="space-y-2">
              <Field label="System Prompt Editor">
                <Textarea
                  typography="code"
                  value={systemPromptDraft}
                  onChange={(event) => setSystemPromptDraft(event.target.value)}
                  rows={8}
                  placeholder="System core prompt for this employee"
                />
              </Field>
              {saveSuccess ? (
                <Alert
                  tone="success"
                  density="compact"
                  icon="status.success"
                  description="Prompt saved."
                />
              ) : null}
            </div>
          </div>
        </div>
      </PanelCard>
    </div>
  )
}
