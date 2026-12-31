import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  measureRenderHostFonts,
  parseFcListFamilies,
  resetRenderHostFontsCache,
} from './renderHostFonts'

const SAMPLE = [
  'Liberation Sans',
  'Liberation Sans',
  'DejaVu Serif',
  'WenQuanYi Zen Hei,文泉驛正黑,文泉驿正黑',
  'IPAGothic,IPAゴシック',
  'Noto Color Emoji',
  '文泉驛正黑',
  '',
].join('\n')

describe('render host fonts', () => {
  beforeEach(() => resetRenderHostFontsCache())

  it('keeps each family once, by its first name, and drops what a template cannot store', () => {
    expect(parseFcListFamilies(SAMPLE)).toEqual([
      'DejaVu Serif',
      'IPAGothic',
      'Liberation Sans',
      'WenQuanYi Zen Hei',
    ])
  })

  it('answers the measured families and measures once within the cache time', async () => {
    const run = vi.fn(async () => SAMPLE)
    const first = await measureRenderHostFonts({ run, now: () => 1_000 })
    expect(first.state).toBe('measured')
    expect(first.families).toContain('Liberation Sans')
    await measureRenderHostFonts({ run, now: () => 2_000 })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('says unknown when fc-list is missing, never an empty list', async () => {
    const result = await measureRenderHostFonts({
      run: async () => {
        throw Object.assign(new Error('spawn fc-list ENOENT'), { code: 'ENOENT' })
      },
    })
    expect(result).toMatchObject({ state: 'unknown', families: null })
  })

  it('says unknown when fc-list names nothing usable', async () => {
    const result = await measureRenderHostFonts({ run: async () => '\n' })
    expect(result.state).toBe('unknown')
  })
})
