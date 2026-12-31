import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  SaraIcon,
} from '@/design-system'
import { useTranslations } from 'next-intl'
import { NoteToolButton } from './NoteToolButton'

export type VisualToolbarState = {
  bold: boolean
  italic: boolean
  list: boolean
  orderedList: boolean
  taskList: boolean
  blockquote: boolean
  inlineCode: boolean
  link: boolean
}

type NoteFormattingToolbarProps = {
  visible: boolean
  headingToolbarValue: string
  visualToolbarState: VisualToolbarState
  onApplyVisualBlock: (value: 'h1' | 'h2' | 'h3' | 'h4' | 'p') => void
  onRunVisualCommand: (command: string) => void
  onToggleUnorderedList: () => void
  onToggleOrderedList: () => void
  onToggleTaskList: () => void
  onToggleBlockquoteLines: () => void
  onToggleInlineCode: () => void
  onInsertCodeBlock: () => void
  onInsertHorizontalRule: () => void
  onEditVisualLink: () => void
  canUndo: boolean
  onUndo: () => void
  canRedo: boolean
  onRedo: () => void
}

export function NoteFormattingToolbar({
  visible,
  headingToolbarValue,
  visualToolbarState,
  onApplyVisualBlock,
  onRunVisualCommand,
  onToggleUnorderedList,
  onToggleOrderedList,
  onToggleTaskList,
  onToggleBlockquoteLines,
  onToggleInlineCode,
  onInsertCodeBlock,
  onInsertHorizontalRule,
  onEditVisualLink,
  canUndo,
  onUndo,
  canRedo,
  onRedo,
}: NoteFormattingToolbarProps) {
  const t = useTranslations('navigation.notes.editor.format')
  const tEditor = useTranslations('navigation.notes.editor')
  if (!visible) return null

  // On a narrow bar these move into the menu behind the three dots (container query on the bar).
  const tools = [
    {
      label: t('list'),
      icon: 'editor.bulletList',
      run: onToggleUnorderedList,
      active: visualToolbarState.list,
    },
    {
      label: t('numberedList'),
      icon: 'editor.orderedList',
      run: onToggleOrderedList,
      active: visualToolbarState.orderedList,
    },
    {
      label: t('taskList'),
      icon: 'editor.taskList',
      run: onToggleTaskList,
      active: visualToolbarState.taskList,
    },
    {
      label: t('blockquote'),
      icon: 'editor.blockquote',
      run: onToggleBlockquoteLines,
      active: visualToolbarState.blockquote,
    },
    {
      label: t('inlineCode'),
      icon: 'editor.source',
      run: onToggleInlineCode,
      active: visualToolbarState.inlineCode,
    },
    { label: t('codeBlock'), icon: 'editor.codeBlock', run: onInsertCodeBlock },
    { label: t('horizontalRule'), icon: 'editor.horizontalRule', run: onInsertHorizontalRule },
    {
      label: t('link'),
      icon: 'editor.link',
      run: onEditVisualLink,
      active: visualToolbarState.link,
    },
  ] as const

  return (
    <div className="nc-toolbar">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            trailingIcon="action.expand"
            aria-label={tEditor('blockStyle')}
            title={tEditor('blockStyle')}
          >
            {headingToolbarValue.toUpperCase()}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" density="compact" width="2xs">
          {(['h1', 'h2', 'h3', 'h4', 'p'] as const).map((block) => (
            <DropdownMenuItem
              key={block}
              onClick={() => {
                if (block !== headingToolbarValue) onApplyVisualBlock(block)
              }}
            >
              <span className="nc-menu-row">
                {block === 'p' ? tEditor('paragraph') : block.toUpperCase()}
                {headingToolbarValue === block ? (
                  <SaraIcon name="action.approve" size="sm" decorative />
                ) : null}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <span className="nc-toolbar-line" aria-hidden="true" />
      <NoteToolButton
        icon="editor.bold"
        label={t('bold')}
        active={visualToolbarState.bold}
        onClick={() => onRunVisualCommand('bold')}
      />
      <NoteToolButton
        icon="editor.italic"
        label={t('italic')}
        active={visualToolbarState.italic}
        onClick={() => onRunVisualCommand('italic')}
      />
      <span className="nc-toolbar-line" aria-hidden="true" />
      <span className="nc-toolbar-more">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="xs"
              iconOnly
              icon="action.more"
              aria-label={t('moreTools')}
              title={t('moreTools')}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="center" density="compact" width="2xs">
            {tools.map((tool) => (
              <DropdownMenuItem key={tool.label} icon={tool.icon} onClick={() => tool.run()}>
                {tool.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
      <span className="nc-toolbar-all">
        {tools.map((tool) => (
          <NoteToolButton
            key={tool.label}
            icon={tool.icon}
            label={tool.label}
            active={'active' in tool ? tool.active : undefined}
            onClick={() => tool.run()}
          />
        ))}
      </span>
      <span className="nc-toolbar-line" aria-hidden="true" />
      <NoteToolButton icon="editor.undo" label={t('undo')} onClick={onUndo} disabled={!canUndo} />
      <NoteToolButton icon="editor.redo" label={t('redo')} onClick={onRedo} disabled={!canRedo} />
    </div>
  )
}
