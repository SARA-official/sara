import sharp from 'sharp'

/**
 * Zone proposal for an uploaded presentation master page.
 *
 * The input is the page rasterised to PNG (see `presentationMasterSchema.raster_dpi`); the output is
 * the set of rectangles the master editor pre-fills: `protected` boxes over artwork that is already
 * on the page and must never be written to, and `body` boxes over the empty space that is left.
 *
 * Pure: a Buffer in, boxes out. No filesystem, no network, no database.
 *
 * DEVIATION FROM THE AGREED SIGNATURE (one word, flagged for the importing lane): the brief named a
 * synchronous `Array<...>` return. sharp has no synchronous decode API, so the decode forces this to
 * be `Promise<MasterZoneBox[]>`. Callers need `await proposeMasterZones(png, opts)`; the parameter
 * list, the box shape and the role vocabulary are exactly as agreed.
 */

export type MasterZoneRole = 'body' | 'protected'

/** One rectangle on the page, in inches from the page's top-left corner. */
export interface MasterZoneBox {
  role: MasterZoneRole
  x_in: number
  y_in: number
  w_in: number
  h_in: number
}

export interface MasterZonePageGeometry {
  dpi: number
  page_w_in: number
  page_h_in: number
}

// ---------------------------------------------------------------------------
// Constants. Each one names the failure it prevents.
// ---------------------------------------------------------------------------

/**
 * Downsample cap: the page is analysed on a grid of at most 320 x 180 cells (aspect preserved).
 * 57,600 cells keeps the whole algorithm far inside its 300 ms budget on a 2000 x 1125 page while
 * still resolving a 1-cell feature, and nearest-neighbour sampling keeps edges crisp instead of
 * blurring anti-aliased art into a mid-grey that no threshold can classify.
 */
const MAX_GRID_COLS = 320
const MAX_GRID_ROWS = 180

/**
 * Coarse lightness bins for finding the page's own dominant tone. 16 bins of 16 levels: fine enough
 * to separate paper from ink, coarse enough that dithering and JPEG-ish noise in a scanned master
 * cannot move the modal bin.
 */
const HISTOGRAM_BINS = 16

/**
 * How far below the page's own dominant tone still counts as paper. A tinted content area
 * (`#EEF1F5`, lightness ~240) and its anti-aliased edges sit a few levels under pure white; a fixed
 * threshold of 250 reads that whole area as ink and proposes nothing. Measuring the tone from the
 * page's own histogram is what makes a tinted page behave like a white one.
 */
const PAPER_TONE_DROP = 24

/**
 * Absolute ceiling on the ink threshold for a light page. Without it the tone-relative rule would
 * classify a pale-grey photograph as paper; nothing brighter than this is ever called ink on a page
 * whose dominant tone is light.
 */
const MAX_INK_LIGHTNESS = 160

/**
 * A pixel at or below this lightness is dark artwork, never paper. It sets which half of the
 * histogram the page's paper tone may be read from: a page with a large dark photograph must not let
 * that photograph's tone be mistaken for the paper it sits on.
 */
const DARK_PAGE_TONE = 96

/**
 * Fraction of the page that must be dark before the page itself is treated as artwork (a full-bleed
 * photo, a dark-mode master, an all-ink page). Then every pixel counts as ink, the empty-space pass
 * finds nothing, and the caller gets the fallback body box -- the safe answer, because proposing a
 * body zone on top of a dark full-bleed image would let the renderer overwrite the artwork. Below
 * this fraction the dark area is content on a page that still has paper, and the remaining free
 * space stays proposable.
 */
const DARK_PAGE_COVERAGE = 0.9

/**
 * Protected pass: an ink connected component must cover at least 2% of the page to become a
 * `protected` box. Below that it is a hairline, a page number or a shadow -- keeping it out of the
 * protected set is what stops a busy page from being tiled in untouchable boxes.
 */
const PROTECTED_MIN_AREA_FRACTION = 0.02

/**
 * Keep-out: ink is dilated by 3 cells before the empty-space pass. Anti-aliased edges, 1px drop
 * shadows and the bleed of a photograph are not part of the component's bounding box, so without
 * this a body zone can be fused with the art beside it and text lands on the artwork's edge.
 */
const KEEP_OUT_DILATION_CELLS = 3

/** Greedy non-overlap: a candidate overlapping an already accepted body box by more than this IoU is rejected. */
const MAX_BODY_IOU = 0.15

/**
 * Margin inset applied to every detected `body` box. Text that starts exactly where the free pixels
 * start looks glued to the artwork beside it; 0.4 in is the smallest inset that reads as a margin
 * and still guarantees the box never touches the paper edge.
 */
const BODY_MARGIN_INSET_IN = 0.4

/** Floors: a body box smaller than this is unusable for a paragraph and is dropped rather than proposed. */
const BODY_MIN_AREA_FRACTION = 0.05
const BODY_MIN_SIDE_IN = 0.6

/** At most 4 body boxes, largest first: the editor is a human surface, and more than four choices is noise. */
const MAX_BODY_ZONES = 4

/** Attempts bound for the greedy empty-space pass: each attempt masks one rectangle, so the loop always terminates. */
const MAX_BODY_ATTEMPTS = MAX_BODY_ZONES * 3

/**
 * Fallback: when no body box survives the floors, propose one box covering the page minus 0.5 in.
 * An empty proposal would silently hide the page in the editor -- the operator would see no zone at
 * all and assume detection found nothing to offer, when in fact the page is simply full.
 */
const FALLBACK_MARGIN_IN = 0.5

/** All returned inches are rounded to 3 decimals (1 mil) so repeated runs compare byte-identical. */
const INCH_DECIMALS = 3

interface Grid {
  cols: number
  rows: number
  /** Greyscale lightness per cell, 0..255. */
  lightness: Uint8Array
}

interface CellRect {
  top: number
  bottom: number
  left: number
  right: number
}

const roundIn = (value: number): number =>
  Math.round(value * 10 ** INCH_DECIMALS) / 10 ** INCH_DECIMALS

const assertPositiveFinite = (label: string, value: number): void => {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`proposeMasterZones: ${label} must be a positive finite number, got ${value}`)
  }
}

/** Decode the PNG and downsample it to the analysis grid with nearest-neighbour sampling. */
const readPageGrid = async (png: Buffer): Promise<Grid> => {
  const source = sharp(png)
  const metadata = await source.metadata()
  const { width, height } = metadata
  if (!width || !height) {
    throw new RangeError('proposeMasterZones: PNG has no readable dimensions')
  }

  // Aspect preserved, capped at MAX_GRID_COLS x MAX_GRID_ROWS. Pages smaller than the cap are
  // analysed pixel-for-pixel so that a 1px feature stays exactly one cell.
  const scale = Math.min(MAX_GRID_COLS / width, MAX_GRID_ROWS / height, 1)
  const cols = Math.max(1, Math.round(width * scale))
  const rows = Math.max(1, Math.round(height * scale))

  const { data, info } = await sharp(png)
    // Alpha composited onto white: a transparent master page is white paper, not ink.
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .greyscale()
    .removeAlpha()
    .resize(cols, rows, { kernel: sharp.kernel.nearest, fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true })

  const channels = info.channels || 1
  if (channels !== 1) {
    // Defensive: raw greyscale without alpha is one byte per cell. Anything else means the pipeline
    // above changed, and reading it as one byte per cell would silently produce garbage zones.
    throw new RangeError(`proposeMasterZones: expected 1 raw channel, got ${channels}`)
  }

  return { cols, rows, lightness: new Uint8Array(data.buffer, data.byteOffset, cols * rows) }
}

/**
 * Lightness below this is ink. Derived from the page's own histogram, never a fixed 250: a fixed
 * value reads a tinted content area as fully inked and proposes nothing usable.
 *
 * Three measurements of the grid, one pass over its cells:
 *
 * 1. how much of the page is dark -- at or above `DARK_PAGE_COVERAGE` the page IS the artwork, so
 *    everything is ink and the fallback body box is returned;
 * 2. the page's paper tone, read as the modal bin *above* `DARK_PAGE_TONE` so that dark artwork on
 *    the page cannot be mistaken for the paper it sits on;
 * 3. the threshold itself: `PAPER_TONE_DROP` below that tone, capped at `MAX_INK_LIGHTNESS`.
 */
const inkThresholdFor = (grid: Grid): number => {
  const levelsPerBin = 256 / HISTOGRAM_BINS
  const bins = new Int32Array(HISTOGRAM_BINS)
  const total = grid.lightness.length
  let darkCells = 0

  for (let i = 0; i < total; i += 1) {
    const level = grid.lightness[i]
    bins[Math.min(HISTOGRAM_BINS - 1, Math.floor(level / levelsPerBin))] += 1
    if (level <= DARK_PAGE_TONE) darkCells += 1
  }

  if (total > 0 && darkCells / total >= DARK_PAGE_COVERAGE) return 256

  // First bin that lies wholly above DARK_PAGE_TONE: the paper half of the histogram.
  const firstPaperBin = Math.min(
    HISTOGRAM_BINS - 1,
    Math.floor(DARK_PAGE_TONE / levelsPerBin) + 1
  )
  let modal = firstPaperBin
  for (let b = firstPaperBin + 1; b < HISTOGRAM_BINS; b += 1) {
    // Strict `>` keeps the darkest bin on a tie, the conservative reading of an ambiguous page.
    if (bins[b] > bins[modal]) modal = b
  }
  // Upper edge of the modal bin, so every level the page's own paper occupies counts as paper.
  const paperTone = modal * levelsPerBin + (levelsPerBin - 1)

  return Math.min(paperTone - PAPER_TONE_DROP, MAX_INK_LIGHTNESS)
}

const inkMask = (grid: Grid, threshold: number): Uint8Array => {
  const ink = new Uint8Array(grid.cols * grid.rows)
  for (let i = 0; i < ink.length; i += 1) ink[i] = grid.lightness[i] < threshold ? 1 : 0
  return ink
}

/**
 * 4-neighbour connected components of ink, iteratively (an explicit stack: a full-bleed page has
 * 57,600 cells in one component and recursion would blow the call stack).
 */
const protectedComponents = (
  ink: Uint8Array,
  cols: number,
  rows: number,
  minCells: number
): CellRect[] => {
  const total = cols * rows
  const seen = new Uint8Array(total)
  const stack = new Int32Array(total)
  const found: CellRect[] = []

  for (let start = 0; start < total; start += 1) {
    if (ink[start] !== 1 || seen[start] === 1) continue
    let sp = 0
    stack[sp++] = start
    seen[start] = 1
    let count = 0
    let minC = cols
    let maxC = -1
    let minR = rows
    let maxR = -1

    while (sp > 0) {
      const idx = stack[--sp]
      count += 1
      const r = (idx / cols) | 0
      const c = idx - r * cols
      if (c < minC) minC = c
      if (c > maxC) maxC = c
      if (r < minR) minR = r
      if (r > maxR) maxR = r

      if (c > 0 && ink[idx - 1] === 1 && seen[idx - 1] === 0) {
        seen[idx - 1] = 1
        stack[sp++] = idx - 1
      }
      if (c + 1 < cols && ink[idx + 1] === 1 && seen[idx + 1] === 0) {
        seen[idx + 1] = 1
        stack[sp++] = idx + 1
      }
      if (r > 0 && ink[idx - cols] === 1 && seen[idx - cols] === 0) {
        seen[idx - cols] = 1
        stack[sp++] = idx - cols
      }
      if (r + 1 < rows && ink[idx + cols] === 1 && seen[idx + cols] === 0) {
        seen[idx + cols] = 1
        stack[sp++] = idx + cols
      }
    }

    if (count >= minCells) found.push({ top: minR, bottom: maxR, left: minC, right: maxC })
  }

  return found
}

/** Dilation by a square structuring element of the given radius, as two separable sliding windows. */
const dilate = (ink: Uint8Array, cols: number, rows: number, radius: number): Uint8Array => {
  const horizontal = new Uint8Array(cols * rows)
  for (let r = 0; r < rows; r += 1) {
    const base = r * cols
    let count = 0
    for (let c = 0; c <= Math.min(radius, cols - 1); c += 1) count += ink[base + c]
    for (let c = 0; c < cols; c += 1) {
      horizontal[base + c] = count > 0 ? 1 : 0
      const leaving = c - radius
      const entering = c + radius + 1
      if (leaving >= 0) count -= ink[base + leaving]
      if (entering < cols) count += ink[base + entering]
    }
  }

  const out = new Uint8Array(cols * rows)
  for (let c = 0; c < cols; c += 1) {
    let count = 0
    for (let r = 0; r <= Math.min(radius, rows - 1); r += 1) count += horizontal[r * cols + c]
    for (let r = 0; r < rows; r += 1) {
      out[r * cols + c] = count > 0 ? 1 : 0
      const leaving = r - radius
      const entering = r + radius + 1
      if (leaving >= 0) count -= horizontal[leaving * cols + c]
      if (entering < rows) count += horizontal[entering * cols + c]
    }
  }
  return out
}

/**
 * Largest all-free rectangle, via the per-row histogram of consecutive empty runs and the classic
 * monotonic-stack largest-rectangle-in-histogram sweep. O(rows * cols).
 */
const largestFreeRectangle = (free: Uint8Array, cols: number, rows: number): CellRect | null => {
  const heights = new Int32Array(cols)
  const stack: number[] = []
  let best: CellRect & { area: number } | null = null

  for (let r = 0; r < rows; r += 1) {
    const base = r * cols
    for (let c = 0; c < cols; c += 1) heights[c] = free[base + c] === 1 ? heights[c] + 1 : 0
    stack.length = 0
    for (let c = 0; c <= cols; c += 1) {
      const height = c === cols ? 0 : heights[c]
      while (stack.length > 0 && heights[stack[stack.length - 1]] >= height) {
        const top = stack.pop() as number
        const rectHeight = heights[top]
        const left = stack.length > 0 ? stack[stack.length - 1] + 1 : 0
        const width = c - left
        const area = rectHeight * width
        // Strict `>` keeps the first (topmost, then leftmost) rectangle of equal area: determinism.
        if (area > 0 && (best === null || area > best.area)) {
          best = { area, top: r - rectHeight + 1, bottom: r, left, right: left + width - 1 }
        }
      }
      stack.push(c)
    }
  }

  return best
}

const intersectionAreaIn = (a: MasterZoneBox, b: MasterZoneBox): number => {
  const w = Math.min(a.x_in + a.w_in, b.x_in + b.w_in) - Math.max(a.x_in, b.x_in)
  const h = Math.min(a.y_in + a.h_in, b.y_in + b.h_in) - Math.max(a.y_in, b.y_in)
  return w > 0 && h > 0 ? w * h : 0
}

const iou = (a: MasterZoneBox, b: MasterZoneBox): number => {
  const overlap = intersectionAreaIn(a, b)
  if (overlap <= 0) return 0
  return overlap / (a.w_in * a.h_in + b.w_in * b.h_in - overlap)
}

/**
 * Propose the zones of one rasterised master page.
 *
 * @param png the page rendered to PNG
 * @param opts page geometry in inches, plus the dpi the page was rasterised at
 * @returns protected boxes first (largest first), then body boxes (largest first)
 */
export async function proposeMasterZones(
  png: Buffer,
  opts: MasterZonePageGeometry
): Promise<MasterZoneBox[]> {
  assertPositiveFinite('dpi', opts.dpi)
  assertPositiveFinite('page_w_in', opts.page_w_in)
  assertPositiveFinite('page_h_in', opts.page_h_in)

  const grid = await readPageGrid(png)
  const { cols, rows } = grid
  const cellWIn = opts.page_w_in / cols
  const cellHIn = opts.page_h_in / rows
  const pageAreaIn = opts.page_w_in * opts.page_h_in

  const ink = inkMask(grid, inkThresholdFor(grid))

  const toBox = (role: MasterZoneRole, rect: CellRect): MasterZoneBox => ({
    role,
    x_in: rect.left * cellWIn,
    y_in: rect.top * cellHIn,
    w_in: (rect.right - rect.left + 1) * cellWIn,
    h_in: (rect.bottom - rect.top + 1) * cellHIn,
  })

  // PROTECTED pass first: this is the pass the feature is named after, and it decides what the
  // empty-space pass is not allowed to touch.
  const protectedBoxes = protectedComponents(
    ink,
    cols,
    rows,
    Math.ceil(PROTECTED_MIN_AREA_FRACTION * cols * rows)
  )
    .map((rect) => toBox('protected', rect))
    .sort(
      (a, b) =>
        b.w_in * b.h_in - a.w_in * a.h_in || a.y_in - b.y_in || a.x_in - b.x_in || a.role.localeCompare(b.role)
    )

  // Keep-out: dilate ink so anti-aliased edges and 1px shadows cannot fuse a zone with the art.
  const blocked = dilate(ink, cols, rows, KEEP_OUT_DILATION_CELLS)
  const free = new Uint8Array(cols * rows)
  for (let i = 0; i < free.length; i += 1) free[i] = blocked[i] === 1 ? 0 : 1

  const bodyBoxes: MasterZoneBox[] = []
  for (let attempt = 0; attempt < MAX_BODY_ATTEMPTS && bodyBoxes.length < MAX_BODY_ZONES; attempt += 1) {
    const rect = largestFreeRectangle(free, cols, rows)
    if (rect === null) break

    // Mask the candidate out of the free grid whether or not it survives the floors, so the next
    // attempt looks at a different region and the loop cannot revisit the same rectangle.
    for (let r = rect.top; r <= rect.bottom; r += 1) {
      const base = r * cols
      for (let c = rect.left; c <= rect.right; c += 1) free[base + c] = 0
    }

    const candidate = toBox('body', rect)
    // Margin inset, applied after detection: never touch the paper edge, never touch the art.
    const inset = Math.min(
      BODY_MARGIN_INSET_IN,
      candidate.w_in / 2,
      candidate.h_in / 2
    )
    const box: MasterZoneBox = {
      role: 'body',
      x_in: candidate.x_in + inset,
      y_in: candidate.y_in + inset,
      w_in: candidate.w_in - inset * 2,
      h_in: candidate.h_in - inset * 2,
    }

    if (box.w_in < BODY_MIN_SIDE_IN || box.h_in < BODY_MIN_SIDE_IN) continue
    if ((box.w_in * box.h_in) / pageAreaIn < BODY_MIN_AREA_FRACTION) continue
    if (bodyBoxes.some((accepted) => iou(accepted, box) > MAX_BODY_IOU)) continue

    bodyBoxes.push(box)
  }

  // Largest first, then a stable positional tiebreak.
  bodyBoxes.sort((a, b) => b.w_in * b.h_in - a.w_in * a.h_in || a.y_in - b.y_in || a.x_in - b.x_in)

  const zones = [...protectedBoxes, ...bodyBoxes]
  if (bodyBoxes.length === 0) {
    const margin = Math.min(
      FALLBACK_MARGIN_IN,
      opts.page_w_in / 2,
      opts.page_h_in / 2
    )
    zones.push({
      role: 'body',
      x_in: margin,
      y_in: margin,
      w_in: opts.page_w_in - margin * 2,
      h_in: opts.page_h_in - margin * 2,
    })
  }

  return zones.map((zone) => ({
    role: zone.role,
    x_in: roundIn(zone.x_in),
    y_in: roundIn(zone.y_in),
    w_in: roundIn(zone.w_in),
    h_in: roundIn(zone.h_in),
  }))
}
