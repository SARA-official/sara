import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const TOKEN_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LIGHT_SOURCE = readFileSync(join(TOKEN_DIRECTORY, 'colors.light.css'), 'utf8')
const DARK_SOURCE = readFileSync(join(TOKEN_DIRECTORY, 'colors.dark.css'), 'utf8')
const TEXT_MUTED = '--sara-color-text-muted'
const MINIMUM_CONTRAST = 4.5

type Srgb = readonly [number, number, number]

const LIGHT_SURFACES = [
  { expectedHex: '#FFFFFF', name: 'surface', token: '--sara-color-bg-surface' },
  { expectedHex: '#F7F5F3', name: 'canvas', token: '--sara-color-bg-canvas' },
  { expectedHex: '#F2EFEA', name: 'panel', token: '--sara-color-bg-panel' },
] as const

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, '')
}

function declarationValues(source: string, tokenName: string): string[] {
  const escapedTokenName = tokenName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const declaration = new RegExp(`^\\s*${escapedTokenName}\\s*:\\s*([^;]+);`, 'gmu')
  return Array.from(withoutComments(source).matchAll(declaration), (match) => match[1].trim())
}

function declarationValue(source: string, tokenName: string): string {
  const values = declarationValues(source, tokenName)
  if (values.length !== 1) throw new Error(`expected one ${tokenName}; found ${values.length}`)
  return values[0]
}

function parseHslTriplet(value: string): readonly [number, number, number] {
  const match = /^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%$/u.exec(value)
  if (!match) throw new Error(`expected an HSL channel triplet; received ${value}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function hslToSrgb([hue, saturationPercent, lightnessPercent]: readonly [
  number,
  number,
  number,
]): Srgb {
  const saturation = saturationPercent / 100
  const lightness = lightnessPercent / 100
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation
  const hueSection = (((hue % 360) + 360) % 360) / 60
  const secondary = chroma * (1 - Math.abs((hueSection % 2) - 1))
  const offset = lightness - chroma / 2
  let channels: Srgb
  if (hueSection < 1) channels = [chroma, secondary, 0]
  else if (hueSection < 2) channels = [secondary, chroma, 0]
  else if (hueSection < 3) channels = [0, chroma, secondary]
  else if (hueSection < 4) channels = [0, secondary, chroma]
  else if (hueSection < 5) channels = [secondary, 0, chroma]
  else channels = [chroma, 0, secondary]

  return [channels[0] + offset, channels[1] + offset, channels[2] + offset]
}

function srgbToHex(srgb: Srgb): string {
  return `#${srgb
    .map((channel) =>
      Math.round(channel * 255)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`.toUpperCase()
}

function linearChannel(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
}

function contrastRatio(foreground: Srgb, background: Srgb): number {
  const luminance = ([red, green, blue]: Srgb) =>
    0.2126 * linearChannel(red) + 0.7152 * linearChannel(green) + 0.0722 * linearChannel(blue)
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a)
  return (values[0] + 0.05) / (values[1] + 0.05)
}

describe('SARA Calm text-muted contrast', () => {
  it('keeps the semantic role owned exactly once by each baseline theme source', () => {
    const owners = readdirSync(TOKEN_DIRECTORY)
      .filter((fileName) => fileName.endsWith('.css'))
      .filter(
        (fileName) =>
          declarationValues(readFileSync(join(TOKEN_DIRECTORY, fileName), 'utf8'), TEXT_MUTED)
            .length > 0
      )
      .sort()

    expect(owners).toEqual(['colors.dark.css', 'colors.light.css', 'themes.generated.css'])
    expect(declarationValues(LIGHT_SOURCE, TEXT_MUTED)).toEqual(['36.7 9.2% 38.4%'])
    expect(declarationValues(DARK_SOURCE, TEXT_MUTED)).toEqual(['38.8 7% 52.4%'])
  })

  it('meets body-text contrast on the canonical light surfaces', () => {
    const foreground = hslToSrgb(parseHslTriplet(declarationValue(LIGHT_SOURCE, TEXT_MUTED)))
    expect(srgbToHex(foreground)).toBe('#6B6459')

    for (const surface of LIGHT_SURFACES) {
      const background = hslToSrgb(parseHslTriplet(declarationValue(LIGHT_SOURCE, surface.token)))
      expect(srgbToHex(background), surface.name).toBe(surface.expectedHex)
      expect(contrastRatio(foreground, background), surface.name).toBeGreaterThanOrEqual(
        MINIMUM_CONTRAST
      )
    }
  })
})
