'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Node, useEditor, useEditorState } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import type { RichTextBlock, RichTextCommand, RichTextToolbarState } from '@/design-system'
import { useCurrentUserProfileQuery } from '@/lib/current-user-profile'
import { useAuth } from '@/lib/supabase/auth-context'
import {
  isAllowedLinkUrl,
  normalizeLinkUrl,
  plainToHtml,
  signatureMarkersToNode,
  signatureNodeToMarkers,
} from './mailBodyHtml'

/**
 * Core's owned signature footer (`<!--sara-signature:start/end-->`) travels through the editor as a
 * wrapper block, so it stays visible, editable and re-marked exactly on output.
 */
const SignatureBlock = Node.create({
  name: 'saraSignature',
  group: 'block',
  content: 'block+',
  defining: true,
  parseHTML: () => [{ tag: 'div[data-sara-signature]' }],
  renderHTML: () => ['div', { 'data-sara-signature': '' }, 0],
})

/** Only the formats Core's outgoing-mail allowlist keeps; no code, no images, no tables. */
const EXTENSIONS = [
  StarterKit.configure({
    code: false,
    codeBlock: false,
    trailingNode: false,
    heading: { levels: [1, 2, 3] },
    link: {
      openOnClick: false,
      autolink: false,
      linkOnPaste: true,
      protocols: ['http', 'https', 'mailto'],
      isAllowedUri: (url: string) => isAllowedLinkUrl(url),
      HTMLAttributes: { rel: null, target: null, class: null },
    },
  }),
  SignatureBlock,
]

interface Options {
  /** Stored HTML body (draft `body_html`); null when the draft only has plain text. */
  html: string | null
  /** Plain body, used when there is no HTML yet. */
  text: string
  disabled: boolean
  ariaLabel: string
  onChange: (html: string, text: string) => void
}

const IDLE_STATE: RichTextToolbarState = {}
const blockOf = (level: number | null): RichTextBlock =>
  level === 1 ? 'h1' : level === 2 ? 'h2' : level === 3 ? 'h3' : 'paragraph'

/** The mail body editor: HTML in, HTML out inside Core's allowlist, with its toolbar wiring. */
export function useMailBodyEditor({ html, text, disabled, ariaLabel, onChange }: Options) {
  const { user } = useAuth()
  // ComposerHost sits outside AppShell's context; observe its existing shared profile query.
  const profile = useCurrentUserProfileQuery(user).data
  const paragraphSpacing = profile?.paragraph_spacing === 'none' ? 'var(--sara-space-0)'
    : profile?.paragraph_spacing === 'large' ? 'var(--sara-space-4)' : 'var(--sara-space-2)'
  const incoming = html !== null ? signatureMarkersToNode(html) : plainToHtml(text)
  // The last HTML the editor itself produced or loaded, so its own echo never re-sets the content.
  const applied = useRef(incoming)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const [linkOpen, setLinkOpen] = useState(false)

  const editor = useEditor({
    extensions: EXTENSIONS,
    content: incoming,
    editable: !disabled,
    immediatelyRender: false,
    editorProps: {
      attributes: { role: 'textbox', 'aria-multiline': 'true', 'aria-label': ariaLabel },
    },
    onUpdate: ({ editor: current }) => {
      const next = current.getHTML()
      applied.current = next
      onChangeRef.current(
        signatureNodeToMarkers(next),
        current.getText({ blockSeparator: '\n\n' })
      )
    },
  })

  useEffect(() => {
    if (!editor) return
    editor.view.dom.style.setProperty('--mail-paragraph-spacing', paragraphSpacing)
  }, [editor, paragraphSpacing])

  useEffect(() => {
    if (!editor) return
    // emitUpdate false: toggling editability is not an edit and must not mark the draft dirty.
    editor.setEditable(!disabled, false)
  }, [editor, disabled])

  // A draft adopted or reloaded from outside replaces the content; typing never does.
  useEffect(() => {
    if (!editor || incoming === applied.current) return
    applied.current = incoming
    editor.commands.setContent(incoming, { emitUpdate: false })
  }, [editor, incoming])

  const state =
    useEditorState({
      editor,
      selector: ({ editor: current }): RichTextToolbarState => {
        if (!current) return IDLE_STATE
        const heading = [1, 2, 3].find((level) => current.isActive('heading', { level })) ?? null
        return {
          bold: current.isActive('bold'),
          italic: current.isActive('italic'),
          underline: current.isActive('underline'),
          strike: current.isActive('strike'),
          bulletList: current.isActive('bulletList'),
          orderedList: current.isActive('orderedList'),
          block: blockOf(heading),
          link: current.isActive('link'),
          canUndo: current.can().undo(),
          canRedo: current.can().redo(),
        }
      },
    }) ?? IDLE_STATE

  const onCommand = useCallback(
    (name: RichTextCommand, value?: string) => {
      if (!editor || disabled) return
      const chain = editor.chain().focus()
      switch (name) {
        case 'bold': return void chain.toggleBold().run()
        case 'italic': return void chain.toggleItalic().run()
        case 'underline': return void chain.toggleUnderline().run()
        case 'strike': return void chain.toggleStrike().run()
        case 'bulletList': return void chain.toggleBulletList().run()
        case 'orderedList': return void chain.toggleOrderedList().run()
        case 'undo': return void chain.undo().run()
        case 'redo': return void chain.redo().run()
        case 'horizontalRule': return void chain.setHorizontalRule().run()
        case 'clearFormatting': return void chain.unsetAllMarks().run()
        case 'block': {
          const level = value === 'h1' ? 1 : value === 'h2' ? 2 : value === 'h3' ? 3 : null
          return void (level ? chain.setHeading({ level }).run() : chain.setParagraph().run())
        }
        default: return
      }
    },
    [editor, disabled]
  )

  const onApplyLink = useCallback(
    (raw: string) => {
      const href = editor && !disabled ? normalizeLinkUrl(raw) : null
      if (!editor || !href) return
      if (editor.state.selection.empty && !editor.isActive('link')) {
        editor
          .chain()
          .focus()
          .insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] })
          .run()
      } else {
        editor.chain().focus().extendMarkRange('link').setLink({ href }).run()
      }
      setLinkOpen(false)
    },
    [editor, disabled]
  )

  const onRemoveLink = useCallback(() => {
    if (disabled) return
    editor?.chain().focus().extendMarkRange('link').unsetLink().run()
    setLinkOpen(false)
  }, [editor, disabled])

  return {
    editor,
    toolbarProps: {
      state,
      onCommand,
      linkOpen,
      onLinkOpenChange: setLinkOpen,
      linkUrl: (editor?.getAttributes('link').href as string | undefined) ?? '',
      onApplyLink,
      onRemoveLink,
    },
  }
}
