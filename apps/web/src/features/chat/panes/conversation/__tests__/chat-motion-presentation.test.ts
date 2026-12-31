import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const HERE = join(__dirname, '..')
const leadInCss = readFileSync(join(HERE, 'ChatLeadIn.module.css'), 'utf8')
const leadInSource = readFileSync(join(HERE, 'ChatLeadIn.tsx'), 'utf8')
const paneCss = readFileSync(join(HERE, 'ConversationPane.module.css'), 'utf8')
const paneSource = readFileSync(join(HERE, 'ConversationPane.tsx'), 'utf8')
const runCss = readFileSync(join(HERE, 'RunCard.module.css'), 'utf8')
const chatScreenCss = readFileSync(join(HERE, '../../ChatScreen.module.css'), 'utf8')
const arrowCss = readFileSync(join(HERE, 'JumpArrow.module.css'), 'utf8')

function linearChannel(value: number): number {
  const channel = value / 255
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
}

function luminance([red, green, blue]: readonly number[]): number {
  return 0.2126 * linearChannel(red) + 0.7152 * linearChannel(green) + 0.0722 * linearChannel(blue)
}

function contrast(foreground: readonly number[], background: readonly number[]): number {
  const light = Math.max(luminance(foreground), luminance(background))
  const dark = Math.min(luminance(foreground), luminance(background))
  return (light + 0.05) / (dark + 0.05)
}

describe('chat motion presentation', () => {
  it('uses the existing dark amber token at measured medium contrast on paper', () => {
    /* --sara-color-human-attention resolves to amber-700 #8a4b08. At 82% over the actual
       paper-200 chat canvas #f7f5f2 it composites to #9e6a32. */
    const paper = [0xf7, 0xf5, 0xf2]
    const compositeAmber = [0x9e, 0x6a, 0x32]
    const ratio = contrast(compositeAmber, paper)

    const dotRule = leadInCss.match(/\.dot\s*\{(?<declarations>[^}]*)\}/u)?.groups?.declarations
    expect(dotRule).toContain('hsl(var(--sara-color-human-attention) / 82%)')
    expect(dotRule).not.toMatch(/agent-accent|teal/u)
    expect(leadInSource.match(/className=\{styles\.dot\}/gu)).toHaveLength(3)
    expect(ratio).toBeGreaterThanOrEqual(3)
    expect(ratio).toBeLessThanOrEqual(5)
  })

  it('offers the arrow by what follows below, never by the direction of a scroll', () => {
    expect(paneSource).toContain('offered={hasUnseenTail}')
    for (const css of [paneCss, chatScreenCss]) expect(css).not.toContain('data-primary-scroll-direction')
  })

  it('turns the ring while SARA works, closes it for an unseen answer, and calms it for less motion', () => {
    expect(arrowCss).toMatch(/\[data-chat-jump='works'\] \.way\s*\{[^}]*stroke-dasharray:\s*28 100;[^}]*1\.15s linear infinite/s)
    expect(arrowCss).toMatch(/\[data-chat-jump='done'\] \.way\s*\{[^}]*stroke-dasharray:\s*100 100/s)
    expect(arrowCss).toContain('@media (prefers-reduced-motion: reduce)')
    expect(arrowCss).toContain(":global([data-reduced-motion='always'])")
  })

  it('spins typed running status and disables it for reduced motion', () => {
    expect(runCss).toContain(".status[data-running='true'] svg")
    expect(runCss).toContain('var(--sara-motion-spinner)')
    expect(runCss).toContain('@media (prefers-reduced-motion: reduce)')
  })
})
