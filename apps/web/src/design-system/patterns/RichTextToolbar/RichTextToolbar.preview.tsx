'use client'

import * as React from 'react'

import { RichTextToolbar } from './RichTextToolbar'
import type {
  RichTextBlock,
  RichTextCommand,
  RichTextDensity,
  RichTextToolbarCopy,
  RichTextToolbarState,
} from './RichTextToolbar'

export interface RichTextToolbarPreviewProps {
  copy: RichTextToolbarCopy
  /** Section captions, one per density. */
  captions: Record<RichTextDensity, string>
  sampleText: string
  editorLabel: string
}

const SHORTCUTS = {
  bold: 'Cmd/Ctrl+B',
  italic: 'Cmd/Ctrl+I',
  underline: 'Cmd/Ctrl+U',
  strike: 'Cmd/Ctrl+Shift+X',
  bulletList: 'Cmd/Ctrl+Shift+8',
  orderedList: 'Cmd/Ctrl+Shift+7',
  link: 'Cmd/Ctrl+K',
  undo: 'Cmd/Ctrl+Z',
  redo: 'Cmd/Ctrl+Shift+Z',
} as const

const EXEC: Partial<Record<RichTextCommand, string>> = {
  bold: 'bold',
  italic: 'italic',
  underline: 'underline',
  strike: 'strikeThrough',
  bulletList: 'insertUnorderedList',
  orderedList: 'insertOrderedList',
  alignLeft: 'justifyLeft',
  alignCenter: 'justifyCenter',
  alignRight: 'justifyRight',
  alignJustify: 'justifyFull',
  indent: 'indent',
  outdent: 'outdent',
  undo: 'undo',
  redo: 'redo',
  horizontalRule: 'insertHorizontalRule',
  clearFormatting: 'removeFormat',
}

const STATE_COMMANDS: Array<[keyof RichTextToolbarState, string]> = [
  ['bold', 'bold'],
  ['italic', 'italic'],
  ['underline', 'underline'],
  ['strike', 'strikeThrough'],
  ['bulletList', 'insertUnorderedList'],
  ['orderedList', 'insertOrderedList'],
  ['alignLeft', 'justifyLeft'],
  ['alignCenter', 'justifyCenter'],
  ['alignRight', 'justifyRight'],
  ['alignJustify', 'justifyFull'],
]

function safeState(command: string): boolean {
  try {
    return document.queryCommandState(command)
  } catch {
    return false
  }
}

/**
 * Stand-in editor: a plain contenteditable driven by document.execCommand. It exists only in this
 * preview file; the product editor is Tiptap and never uses execCommand.
 */
function StandIn({
  density,
  caption,
  copy,
  sampleText,
  editorLabel,
}: {
  density: RichTextDensity
  caption: string
  copy: RichTextToolbarCopy
  sampleText: string
  editorLabel: string
}) {
  const editorRef = React.useRef<HTMLDivElement | null>(null)
  const savedRange = React.useRef<Range | null>(null)
  const [state, setState] = React.useState<RichTextToolbarState>({})
  const [linkOpen, setLinkOpen] = React.useState(false)
  const [linkUrl, setLinkUrl] = React.useState('')

  const inEditor = (node: Node | null) => Boolean(node && editorRef.current?.contains(node))

  const refresh = React.useCallback(() => {
    const selection = document.getSelection()
    if (!selection || !inEditor(selection.anchorNode)) return
    const next: RichTextToolbarState = {}
    for (const [key, command] of STATE_COMMANDS) (next as Record<string, boolean>)[key] = safeState(command)
    let blockValue = ''
    try {
      blockValue = document.queryCommandValue('formatBlock').toLowerCase()
    } catch {
      blockValue = ''
    }
    next.block = (['h1', 'h2', 'h3'].includes(blockValue) ? blockValue : 'paragraph') as RichTextBlock
    next.link = Boolean(selection.anchorNode?.parentElement?.closest('a'))
    try {
      next.canUndo = document.queryCommandEnabled('undo')
      next.canRedo = document.queryCommandEnabled('redo')
    } catch {
      next.canUndo = false
      next.canRedo = false
    }
    setState(next)
  }, [])

  React.useEffect(() => {
    document.addEventListener('selectionchange', refresh)
    return () => document.removeEventListener('selectionchange', refresh)
  }, [refresh])

  const restoreSelection = () => {
    editorRef.current?.focus()
    const range = savedRange.current
    const selection = document.getSelection()
    if (range && selection) {
      selection.removeAllRanges()
      selection.addRange(range)
    }
  }

  const onCommand = (name: RichTextCommand, value?: string) => {
    editorRef.current?.focus()
    if (name === 'block') {
      document.execCommand('formatBlock', false, value === 'paragraph' ? 'p' : (value ?? 'p'))
    } else {
      const exec = EXEC[name]
      if (exec) document.execCommand(exec)
    }
    refresh()
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 'var(--sara-space-2)' }}>
      <p
        style={{
          margin: 0,
          color: 'hsl(var(--sara-color-text-muted))',
          fontSize: 'var(--sara-text-body-small-size)',
        }}
      >
        {caption}
      </p>
      <div
        style={{
          maxInlineSize: density === 'compact' ? 'calc(var(--sara-space-8) * 14)' : undefined,
          border: 'var(--sara-border-width-default) solid hsl(var(--sara-color-border-default))',
          borderRadius: 'var(--sara-radius-lg)',
          background: 'hsl(var(--sara-color-bg-surface))',
          overflow: 'visible',
          display: 'flex',
          flexDirection: density === 'touch' ? 'column-reverse' : 'column',
        }}
      >
        <RichTextToolbar
          density={density}
          copy={copy}
          state={state}
          shortcuts={SHORTCUTS}
          onCommand={onCommand}
          linkOpen={linkOpen}
          linkUrl={linkUrl}
          onLinkOpenChange={(open) => {
            if (open) {
              const selection = document.getSelection()
              savedRange.current =
                selection && selection.rangeCount > 0 && inEditor(selection.anchorNode)
                  ? selection.getRangeAt(0).cloneRange()
                  : null
              setLinkUrl(
                (selection?.anchorNode?.parentElement?.closest('a') as HTMLAnchorElement | null)?.getAttribute(
                  'href'
                ) ?? ''
              )
            }
            setLinkOpen(open)
            if (!open) restoreSelection()
          }}
          onApplyLink={(url) => {
            restoreSelection()
            document.execCommand('createLink', false, url)
            setLinkOpen(false)
            refresh()
          }}
          onRemoveLink={() => {
            restoreSelection()
            document.execCommand('unlink')
            setLinkOpen(false)
            refresh()
          }}
        />
        <div
          ref={editorRef}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label={editorLabel}
          style={{
            minBlockSize: 'calc(var(--sara-space-8) * 3)',
            padding: 'var(--sara-space-3)',
            outline: 0,
            color: 'hsl(var(--sara-color-text-primary))',
            fontSize: 'var(--sara-text-body-size)',
            lineHeight: 'var(--sara-text-body-line-height)',
          }}
        >
          {sampleText}
        </div>
      </div>
    </div>
  )
}

export function RichTextToolbarPreview({ copy, captions, sampleText, editorLabel }: RichTextToolbarPreviewProps) {
  const densities: RichTextDensity[] = ['compact', 'wide', 'touch']
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 'var(--sara-space-6)' }}>
      {densities.map((density) => (
        <StandIn
          key={density}
          density={density}
          caption={captions[density]}
          copy={copy}
          sampleText={sampleText}
          editorLabel={editorLabel}
        />
      ))}
    </div>
  )
}
