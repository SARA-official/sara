import { useCallback, useEffect, useState } from 'react'

import { notesApi, type NoteAiAction } from '@/lib/api/notes'

export type AiSelectionTarget = {
  hasSelection: boolean
  start: number | null
  end: number | null
  selectedText: string
}

type UseNoteAiActionsOptions = {
  onError: (title: string, error: unknown) => void
  onNotice?: (title: string, description: string) => void
  onAccepted?: () => void
  selectedNoteId?: string | null
  markdown?: string
  getSelectionTarget?: () => AiSelectionTarget
  updateMarkdownValue?: (value: string, options?: { coalesce?: boolean }) => void
}

/** Step keys under `navigation.notes.editor.aiProgress`; the label is translated where it is shown. */
export const AI_PROGRESS_STEPS = ['analyzing', 'planning', 'drafting', 'finalizing'] as const

export function useNoteAiActions({
  onError,
  onNotice = () => undefined,
  onAccepted = () => undefined,
  selectedNoteId = null,
  markdown = '',
  getSelectionTarget = () => ({
    hasSelection: false,
    start: null,
    end: null,
    selectedText: '',
  }),
  updateMarkdownValue = () => undefined,
}: UseNoteAiActionsOptions) {
  const [aiMenuOpen, setAiMenuOpen] = useState(false)
  const [aiBusy, setAiBusy] = useState(false)
  const [aiPreviewOpen, setAiPreviewOpen] = useState(false)
  const [aiActionDraft, setAiActionDraft] = useState<NoteAiAction>('structure')
  const [aiPreviewMarkdown, setAiPreviewMarkdown] = useState('')
  const [aiRequestInstruction, setAiRequestInstruction] = useState('')
  const [aiSelectionTarget, setAiSelectionTarget] = useState<AiSelectionTarget | null>(null)
  const [aiProgressStep, setAiProgressStep] = useState(0)

  useEffect(() => {
    if (!aiBusy) {
      setAiProgressStep(0)
      return
    }
    const timer = setInterval(() => {
      setAiProgressStep((previous) => (previous + 1) % AI_PROGRESS_STEPS.length)
    }, 800)
    return () => clearInterval(timer)
  }, [aiBusy])

  const runAction = useCallback(
    async (
      noteId: string,
      action: NoteAiAction,
      inputMarkdown: string,
      instruction?: string,
      errorTitle = 'AI action failed'
    ) => {
      setAiProgressStep(0)
      setAiBusy(true)
      try {
        const result = await notesApi.runAiAction(noteId, {
          action,
          input_markdown: inputMarkdown,
          ...(instruction?.trim() ? { instruction: instruction.trim() } : {}),
        })
        return result.output_markdown
      } catch (error) {
        onError(errorTitle, error)
        return null
      } finally {
        setAiBusy(false)
      }
    },
    [onError]
  )

  const applyAiResult = useCallback(
    (nextText: string, target: AiSelectionTarget | null) => {
      if (!target || !target.hasSelection) {
        updateMarkdownValue(nextText)
        return
      }

      if (
        typeof target.start === 'number' &&
        typeof target.end === 'number' &&
        target.end > target.start &&
        target.end <= markdown.length
      ) {
        updateMarkdownValue(
          `${markdown.slice(0, target.start)}${nextText}${markdown.slice(target.end)}`,
          { coalesce: false }
        )
        return
      }

      if (target.selectedText) {
        const index = markdown.indexOf(target.selectedText)
        if (index >= 0) {
          updateMarkdownValue(
            `${markdown.slice(0, index)}${nextText}${markdown.slice(index + target.selectedText.length)}`,
            { coalesce: false }
          )
          return
        }
      }

      updateMarkdownValue(nextText, { coalesce: false })
    },
    [markdown, updateMarkdownValue]
  )

  const runNoteAiAction = useCallback(
    async (action: NoteAiAction, instruction?: string) => {
      if (!selectedNoteId) return
      setAiMenuOpen(false)
      const target = aiSelectionTarget || getSelectionTarget()
      const inputMarkdown = target.hasSelection ? target.selectedText : markdown
      if (!inputMarkdown.trim()) {
        onNotice('Nothing to process', 'Write or select text before using AI assistance.')
        return
      }

      setAiSelectionTarget(target)
      const outputMarkdown = await runAction(selectedNoteId, action, inputMarkdown, instruction)
      if (outputMarkdown !== null) {
        setAiActionDraft(action)
        setAiPreviewMarkdown(outputMarkdown)
        setAiPreviewOpen(true)
      }
    },
    [aiSelectionTarget, getSelectionTarget, markdown, onNotice, runAction, selectedNoteId]
  )

  const handleAiRequestChange = useCallback(async () => {
    if (!selectedNoteId || !aiPreviewMarkdown.trim()) return
    const outputMarkdown = await runAction(
      selectedNoteId,
      aiActionDraft,
      aiPreviewMarkdown,
      aiRequestInstruction,
      'Failed to request change'
    )
    if (outputMarkdown !== null) {
      setAiPreviewMarkdown(outputMarkdown)
      setAiRequestInstruction('')
    }
  }, [aiActionDraft, aiPreviewMarkdown, aiRequestInstruction, runAction, selectedNoteId])

  const handleAiAccept = useCallback(() => {
    applyAiResult(aiPreviewMarkdown, aiSelectionTarget)
    setAiPreviewOpen(false)
    setAiRequestInstruction('')
    setAiSelectionTarget(null)
    onAccepted()
  }, [aiPreviewMarkdown, aiSelectionTarget, applyAiResult, onAccepted])

  return {
    aiMenuOpen,
    setAiMenuOpen,
    aiBusy,
    setAiBusy,
    aiPreviewOpen,
    setAiPreviewOpen,
    aiActionDraft,
    setAiActionDraft,
    aiPreviewMarkdown,
    setAiPreviewMarkdown,
    aiRequestInstruction,
    setAiRequestInstruction,
    aiSelectionTarget,
    setAiSelectionTarget,
    aiProgressStep,
    setAiProgressStep,
    runAction,
    runNoteAiAction,
    handleAiRequestChange,
    handleAiAccept,
  }
}
