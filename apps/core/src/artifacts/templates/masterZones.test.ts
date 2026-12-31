import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { proposeMasterZones, type MasterZoneBox } from './masterZones'

/*
 * Synthetic pages only: every PNG here is built in memory with sharp from a raw RGB buffer, so the
 * geometry is exact and no fixture file can drift away from what the test asserts.
 *
 * Two page sizes are used on purpose. The 2000 x 1125 page is the real raster size (150 dpi over
 * 13.333 x 7.5 in) and exercises the downsample path. The 320 x 180 page lands exactly on the
 * analysis grid (scale 1), so one PNG pixel is one grid cell and a 1px feature is asserted without
 * guessing which source column nearest-neighbour sampling happened to pick.
 */

const PAGE_W_IN = 13.333
const PAGE_H_IN = 7.5
const RASTER_DPI = 150
const PAGE_AREA_IN = PAGE_W_IN * PAGE_H_IN

/** Mirrors of the implementation's constants, so the tests assert the agreed numbers, not drift. */
const BODY_MARGIN_INSET_IN = 0.4
const KEEP_OUT_DILATION_CELLS = 3
const BODY_MIN_SIDE_IN = 0.6
const BODY_MIN_AREA_FRACTION = 0.05
const FALLBACK_MARGIN_IN = 0.5

type Rgb = [number, number, number]

const WHITE: Rgb = [255, 255, 255]
const TINT: Rgb = [0xee, 0xf1, 0xf5]
const INK: Rgb = [0x1f, 0x29, 0x37]
const ART: Rgb = [0x37, 0x41, 0x51]
const FOOTER: Rgb = [0x11, 0x18, 0x27]
const SHADOW: Rgb = [0x6b, 0x72, 0x80]
const NEAR_BLACK: Rgb = [0x0b, 0x0c, 0x0d]

class Canvas {
  private readonly data: Buffer

  constructor(
    readonly width: number,
    readonly height: number,
    background: Rgb
  ) {
    this.data = Buffer.alloc(width * height * 3)
    this.rect(0, 0, width, height, background)
  }

  rect(x: number, y: number, w: number, h: number, colour: Rgb): this {
    for (let row = y; row < y + h; row += 1) {
      const base = (row * this.width + x) * 3
      for (let col = 0; col < w; col += 1) {
        this.data[base + col * 3] = colour[0]
        this.data[base + col * 3 + 1] = colour[1]
        this.data[base + col * 3 + 2] = colour[2]
      }
    }
    return this
  }

  png(): Promise<Buffer> {
    return sharp(this.data, { raw: { width: this.width, height: this.height, channels: 3 } })
      .png()
      .toBuffer()
  }
}

const boxes = (zones: MasterZoneBox[], role: MasterZoneBox['role']): MasterZoneBox[] =>
  zones.filter((zone) => zone.role === role)

const areaOf = (box: MasterZoneBox): number => box.w_in * box.h_in

const intersects = (a: MasterZoneBox, b: MasterZoneBox): boolean =>
  a.x_in < b.x_in + b.w_in && b.x_in < a.x_in + a.w_in && a.y_in < b.y_in + b.h_in && b.y_in < a.y_in + a.h_in

const contains = (outer: MasterZoneBox, inner: MasterZoneBox, tolerance = 0.02): boolean =>
  outer.x_in <= inner.x_in + tolerance &&
  outer.y_in <= inner.y_in + tolerance &&
  outer.x_in + outer.w_in >= inner.x_in + inner.w_in - tolerance &&
  outer.y_in + outer.h_in >= inner.y_in + inner.h_in - tolerance

const rectIn = (x: number, y: number, w: number, h: number): MasterZoneBox => ({
  role: 'protected',
  x_in: x,
  y_in: y,
  w_in: w,
  h_in: h,
})

/** The page's own geometry in inches for a rectangle given in pixels. */
const pxRectIn = (x: number, y: number, w: number, h: number, pageW: number, pageH: number): MasterZoneBox =>
  rectIn(
    (x / pageW) * PAGE_W_IN,
    (y / pageH) * PAGE_H_IN,
    (w / pageW) * PAGE_W_IN,
    (h / pageH) * PAGE_H_IN
  )

const propose = (png: Buffer): Promise<MasterZoneBox[]> =>
  proposeMasterZones(png, { dpi: RASTER_DPI, page_w_in: PAGE_W_IN, page_h_in: PAGE_H_IN })

/** The three art regions of page 1, in inches. */
const fullPageArt = () => {
  const topBar = pxRectIn(0, 0, 2000, 90, 2000, 1125)
  const rightArt = pxRectIn(1500, 300, 500, 500, 2000, 1125)
  const footerBand = pxRectIn(0, 1035, 2000, 90, 2000, 1125)
  return { topBar, rightArt, footerBand }
}

const pageOnePng = (): Promise<Buffer> => {
  const canvas = new Canvas(2000, 1125, WHITE)
  canvas.rect(0, 0, 2000, 90, INK) // top bar
  canvas.rect(1500, 300, 500, 500, ART) // right art block
  canvas.rect(0, 1035, 2000, 90, FOOTER) // footer band
  return canvas.png()
}

describe('proposeMasterZones', () => {
  it('protects the top bar, the right art block and the footer, and proposes a body box inside the free rectangle', async () => {
    const zones = await propose(await pageOnePng())
    const protectedBoxes = boxes(zones, 'protected')
    const bodyBoxes = boxes(zones, 'body')
    const { topBar, rightArt, footerBand } = fullPageArt()

    // Each art region is covered by a protected box (bbox quantisation to the grid allows a cell of slop).
    for (const region of [topBar, rightArt, footerBand]) {
      const covering = protectedBoxes.filter((box) => intersects(box, region))
      expect(covering.length).toBeGreaterThan(0)
      const covered = covering.reduce(
        (best, box) =>
          Math.max(
            best,
            (Math.min(box.x_in + box.w_in, region.x_in + region.w_in) - Math.max(box.x_in, region.x_in)) *
              (Math.min(box.y_in + box.h_in, region.y_in + region.h_in) - Math.max(box.y_in, region.y_in))
          ),
        0
      )
      expect(covered / areaOf(region)).toBeGreaterThan(0.6)
    }

    expect(bodyBoxes.length).toBeGreaterThan(0)
    const body = bodyBoxes[0]

    // The free rectangle is x 0..10 in, y 0.6..6.9 in (left of the art block, between bar and footer).
    expect(body.x_in).toBeCloseTo(BODY_MARGIN_INSET_IN, 1) // inset from the paper edge it touches
    expect(body.y_in).toBeGreaterThan(0.6)
    expect(body.x_in + body.w_in).toBeLessThanOrEqual(10.05)
    expect(body.y_in + body.h_in).toBeLessThanOrEqual(6.95)
    expect(body.w_in).toBeGreaterThan(5)
    expect(body.h_in).toBeGreaterThan(3)

    // It touches no ink: no overlap with any protected box.
    for (const box of protectedBoxes) expect(intersects(body, box)).toBe(false)
  })

  it('reads a tinted page as paper, not as ink: the white content rectangle stays proposable', async () => {
    const canvas = new Canvas(2000, 1125, TINT)
    // Content rectangle inset 1 in on every side: x 1..12.333 in, y 1..6.5 in.
    canvas.rect(150, 150, 1700, 825, WHITE)
    const contentRect = pxRectIn(150, 150, 1700, 825, 2000, 1125)

    const zones = await propose(await canvas.png())

    /*
     * #EEF1F5 has greyscale lightness ~240, so a fixed threshold of 250 would classify the whole
     * background as ink: one protected box covering the page and nothing left to propose. The
     * threshold comes from the page's own histogram instead, so the tint is paper.
     */
    expect(boxes(zones, 'protected')).toHaveLength(0)

    const bodyBoxes = boxes(zones, 'body')
    expect(bodyBoxes.length).toBeGreaterThan(0)
    // The content rectangle is proposed as body: it lies inside the proposed box.
    expect(contains(bodyBoxes[0], contentRect)).toBe(true)
    expect(areaOf(bodyBoxes[0]) / PAGE_AREA_IN).toBeGreaterThanOrEqual(BODY_MIN_AREA_FRACTION)
  })

  it('does not fuse a 1px shadow line with the art beside it, and keeps the body zone out of the keep-out', async () => {
    // 320 x 180: one PNG pixel is one grid cell, so the 1px shadow is exactly one cell wide.
    const canvas = new Canvas(320, 180, WHITE)
    canvas.rect(0, 0, 80, 180, ART) // art block, cols 0..79
    canvas.rect(81, 0, 1, 180, SHADOW) // 1px drop shadow, col 81 -- a gap of one free column at 80

    const zones = await propose(await canvas.png())
    const protectedBoxes = boxes(zones, 'protected')
    const bodyBoxes = boxes(zones, 'body')

    const cellWIn = PAGE_W_IN / 320
    const shadowXIn = 81 * cellWIn
    const shadowRect = rectIn(shadowXIn, 0, cellWIn, PAGE_H_IN)
    const keepOutIn = KEEP_OUT_DILATION_CELLS * cellWIn

    // The art block is protected ...
    expect(protectedBoxes.length).toBe(1)
    expect(protectedBoxes[0].x_in).toBeCloseTo(0, 2)
    // ... and the shadow is NOT fused into it: no protected box reaches the shadow column.
    // (1 x 180 cells is 0.3% of the page, below the 2% protected floor.)
    for (const box of protectedBoxes) {
      expect(box.x_in + box.w_in).toBeLessThanOrEqual(shadowXIn + 1e-6)
    }

    expect(bodyBoxes).toHaveLength(1)
    const body = bodyBoxes[0]
    expect(intersects(body, shadowRect)).toBe(false)
    /*
     * The keep-out, measured before the 0.4 in margin inset: the detected rectangle starts at least
     * three cells clear of the shadow. Without the dilation the free run would start immediately
     * after the shadow column and this assertion would fail.
     */
    expect(body.x_in - BODY_MARGIN_INSET_IN).toBeGreaterThanOrEqual(shadowXIn + cellWIn + keepOutIn - 1e-3)
  })

  it('drops a sliver gap and a box below 5% of the page area', async () => {
    const canvas = new Canvas(320, 180, WHITE)
    canvas.rect(0, 0, 192, 180, INK) // big ink block on the left -> the right strip stays free
    canvas.rect(60, 60, 41, 31, WHITE) // small free pocket inside the ink: 1.5% of the page
    canvas.rect(0, 140, 192, 2, WHITE) // sliver gap: 2 cells tall = 0.083 in

    const zones = await propose(await canvas.png())
    const bodyBoxes = boxes(zones, 'body')

    const cellWIn = PAGE_W_IN / 320
    const cellHIn = PAGE_H_IN / 180
    const pocket = rectIn(60 * cellWIn, 60 * cellHIn, 41 * cellWIn, 31 * cellHIn)
    const sliver = rectIn(0, 140 * cellHIn, 192 * cellWIn, 2 * cellHIn)

    // The right strip is the only usable free region.
    expect(bodyBoxes).toHaveLength(1)
    expect(bodyBoxes[0].x_in).toBeGreaterThanOrEqual(192 * cellWIn)

    for (const box of bodyBoxes) {
      expect(box.w_in).toBeGreaterThanOrEqual(BODY_MIN_SIDE_IN)
      expect(box.h_in).toBeGreaterThanOrEqual(BODY_MIN_SIDE_IN)
      expect(areaOf(box) / PAGE_AREA_IN).toBeGreaterThanOrEqual(BODY_MIN_AREA_FRACTION)
      // Neither the sliver nor the small pocket was proposed.
      expect(contains(box, pocket, 0)).toBe(false)
      expect(contains(box, sliver, 0)).toBe(false)
      expect(areaOf(box)).toBeGreaterThan(areaOf(pocket))
    }
  })

  it('returns the fallback full-page-minus-margin body box for an all-ink page', async () => {
    const canvas = new Canvas(800, 450, NEAR_BLACK)
    const zones = await propose(await canvas.png())
    const bodyBoxes = boxes(zones, 'body')

    expect(bodyBoxes).toHaveLength(1)
    expect(bodyBoxes[0]).toEqual({
      role: 'body',
      x_in: FALLBACK_MARGIN_IN,
      y_in: FALLBACK_MARGIN_IN,
      w_in: Math.round((PAGE_W_IN - FALLBACK_MARGIN_IN * 2) * 1000) / 1000,
      h_in: Math.round((PAGE_H_IN - FALLBACK_MARGIN_IN * 2) * 1000) / 1000,
    })
  })

  it('is deterministic: the same input twice yields identical output', async () => {
    const png = await pageOnePng()
    const first = await propose(png)
    const second = await propose(png)

    expect(second).toEqual(first)
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  it('stays inside the 300 ms budget on a 2000 x 1125 page', async () => {
    const png = await pageOnePng()
    const runs: number[] = []

    for (let run = 0; run < 5; run += 1) {
      const started = process.hrtime.bigint()
      const zones = await propose(png)
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
      runs.push(elapsedMs)
      expect(zones.length).toBeGreaterThan(0)
    }

    const sorted = [...runs].sort((a, b) => a - b)
    const medianMs = sorted[Math.floor(sorted.length / 2)]
    // Quoted in the report: the measured per-page cost, five runs.
    console.log(
      `proposeMasterZones 2000x1125 ms per run: ${runs.map((ms) => ms.toFixed(1)).join(', ')} | median ${medianMs.toFixed(1)} ms`
    )
    expect(medianMs).toBeLessThan(300)
  })
})
