'use client'

/**
 * The source numbers SARA writes into her text ("[14]", "[1, 2]") become the way to the source (owner,
 * 2026-12-30). The words stay as stored; only a number that names exactly one source of this message
 * turns into something to tap. Never inside code or an existing link.
 */

import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react'

import type { ChatSourceView } from '../../model/read-model'
import { sourceHref } from './source-link'

import styles from './MarkdownBody.module.css'

const CITATION = /\[(\d{1,5}(?:\s*,\s*\d{1,5})*)\]/gu
const CITATION_HREF = /^#cite-(\d+)$/u

interface Node {
  type: string
  value?: string
  url?: string
  children?: Node[]
}

/** The sources a number can stand for. A number that two different sources carry stands for none. */
export function citedSources(sources: readonly ChatSourceView[]): ReadonlyMap<number, ChatSourceView> {
  const found = new Map<number, ChatSourceView>()
  const twice = new Set<number>()
  for (const source of sources) {
    const number = source.citationNumber
    if (number === undefined || source.ownChat) continue
    const first = found.get(number)
    if (first && first.url !== source.url) twice.add(number)
    else found.set(number, source)
  }
  for (const number of twice) found.delete(number)
  return found
}

/** The numbers that are not shown: they name the conversation being read, and nothing else. */
export function ownNumbers(sources: readonly ChatSourceView[]): ReadonlySet<number> {
  const own = new Set<number>()
  for (const source of sources) if (source.ownChat && source.citationNumber !== undefined) own.add(source.citationNumber)
  for (const source of sources) if (!source.ownChat && source.citationNumber !== undefined) own.delete(source.citationNumber)
  return own
}

const text = (value: string): Node => ({ type: 'text', value })
const link = (number: number, label: string): Node => ({ type: 'link', url: `#cite-${number}`, children: [text(label)] })

function split(value: string, cited: ReadonlyMap<number, ChatSourceView>, hidden: ReadonlySet<number>): Node[] {
  const parts: Node[] = []
  let done = 0
  for (const match of value.matchAll(CITATION)) {
    const written = match[1]!.split(',').map((part) => Number(part.trim()))
    const numbers = written.filter((number) => !hidden.has(number))
    if (numbers.length === written.length && !numbers.some((number) => cited.has(number))) continue
    const before = value.slice(done, match.index)
    done = match.index + match[0].length
    // Nothing is left of the bracket: it goes, and the space that led to it.
    if (!numbers.length) {
      parts.push(text(before.replace(/[^\S\n]+$/u, '')))
      continue
    }
    parts.push(text(before))
    // One number is tapped with its brackets, the larger target; a list gets one place per number.
    if (numbers.length === 1) parts.push(cited.has(numbers[0]!) ? link(numbers[0]!, `[${numbers[0]}]`) : text(`[${numbers[0]}]`))
    else {
      numbers.forEach((number, index) => {
        parts.push(text(index ? ', ' : '['), cited.has(number) ? link(number, String(number)) : text(String(number)))
      })
      parts.push(text(']'))
    }
  }
  if (!done) return [text(value)]
  parts.push(text(value.slice(done)))
  return parts.filter((part) => part.type !== 'text' || part.value)
}

export function remarkCitations(cited: ReadonlyMap<number, ChatSourceView>, hidden: ReadonlySet<number>) {
  const visit = (node: Node) => {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return
    node.children = node.children.flatMap((child) => {
      if (child.type === 'text') return split(child.value ?? '', cited, hidden)
      visit(child)
      return [child]
    })
  }
  return () => (tree: unknown) => visit(tree as Node)
}

export function citationNumberOf(href: string | undefined): number | null {
  const match = href ? CITATION_HREF.exec(href) : null
  return match ? Number(match[1]) : null
}

/** A page of the app opens here, so that "back" leads to the chat; anything else opens beside it. */
export function CitationLink({ source, number, onOpenSource, children }: {
  source: ChatSourceView
  number: number
  onOpenSource?: ((source: ChatSourceView) => void) | null
  children: ReactNode
}) {
  const router = useRouter()
  const label = useTranslations('chat')('citation.label', { ordinal: number })
  const href = sourceHref(source)
  if (!href) {
    if (!onOpenSource) return <>{children}</>
    // Not a button element: that one is laid out as a box of its own and moved the line it stands in.
    const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      onOpenSource(source)
    }
    return (
      <span role="button" tabIndex={0} className={styles.citation} aria-label={label} title={source.title}
        onClick={() => onOpenSource(source)} onKeyDown={onKeyDown}>
        {children}
      </span>
    )
  }
  const openHere = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return
    const url = new URL(href, window.location.href)
    if (url.origin !== window.location.origin) return
    event.preventDefault()
    router.push(`${url.pathname}${url.search}${url.hash}`)
  }
  return (
    <a className={styles.citation} href={href} target="_blank" rel="noopener noreferrer"
      aria-label={label} title={source.title} onClick={openHere}>
      {children}
    </a>
  )
}
