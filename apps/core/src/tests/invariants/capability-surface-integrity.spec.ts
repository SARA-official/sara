import { readFile, readdir } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import {
  MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES,
  modelManifestByteLength,
} from '../../toolbroker/capabilities/CapabilityGraphContracts'
import { buildBoundedToolBrokerModelManifest } from '../../toolbroker/capabilities/CapabilityGraphSnapshotService'

/**
 * CHAT-018 — No silent capability reduction.
 *
 * `docs/rules/chat.md` carries the approved statement. This file is its gate.
 *
 * ## Why this is a ratchet and not a plain assertion
 *
 * The invariant was introduced with three measured violations, so the gate is a ratchet rather
 * than a detector that can be made green by forgetting known defects. Those three violations are
 * fixed on current `dev`, and the pinned inventory is now empty. The ratchet machinery remains:
 * any new violation fails, and any future reviewed pin must also fail once its defect is fixed.
 *
 * ## Why the pins cannot rot
 *
 * `expectInvariant` fails in **both** directions. A pinned violation that stops reproducing fails
 * with an instruction to delete the pin. That is deliberate: this repository has shipped a
 * boundary test that went vacuously green for five days, and a pin that outlives its defect is
 * exactly that failure mode. The cost is that whoever fixes a violation must also delete one line
 * here — which is the point, because that line is the register of what is still broken.
 */

const coreRoot = process.cwd()

/**
 * Every entry would be a measured violation of CHAT-018 that exists on `dev`. There are currently
 * no known violations. Deleting an entry is how a fix is recorded; adding one requires the same
 * review as any other trust-root change.
 */
const PINNED_VIOLATIONS = new Map<string, string>()

/**
 * Fails in both directions.
 *
 * - Not pinned and the invariant does not hold -> a new silent reduction. Red.
 * - Pinned and the invariant *does* hold -> the defect is gone and the pin is stale. Red, with the
 *   line to delete.
 */
function expectInvariant(id: string, holds: boolean, detail: string): void {
  const pin = PINNED_VIOLATIONS.get(id)
  if (pin !== undefined) {
    expect(
      holds,
      `CHAT-018: pinned violation "${id}" no longer reproduces. Delete its entry from ` +
        `PINNED_VIOLATIONS in this file — a ratchet pin must not outlive its defect. Pin text: ${pin}`
    ).toBe(false)
    return
  }
  expect(holds, `CHAT-018 violated — ${id}. ${detail}`).toBe(true)
}

// ---------------------------------------------------------------------------------------------
// Arm 1 — readiness probes must not collapse "could not determine" into "not ready".
// ---------------------------------------------------------------------------------------------

/**
 * The chat capability surface: every module that decides, bounds, or reports what the model can
 * reach. These are a subset of the `chat-research` domain paths in `docs/rules/registry.yaml`.
 */
const SURFACE_ROOTS = [
  'src/toolbroker',
  'src/ai-employees',
  'src/services/chat',
  'src/workplanner',
  'src/queues',
  'src/workers',
  'src/routes/chat',
]

/** A returned field or local gate state that withdraws capability from a caller. */
const SUPPRESSING_DECISION =
  /(?:\b[a-z_]*(ready|available|enabled)\s*:\s*false\b|\bstate\s*=\s*['"`]disabled['"`])/

/**
 * The approved vocabulary for "the probe did not answer". A catch block that withdraws capability
 * must emit one of these, so that a caller — and a reader of the persisted value — can separate
 * *not ready* from *could not determine*. Widening this vocabulary is a trust-root change: every
 * token added here is a new way for a silent reduction to pass the gate.
 */
const UNDETERMINED_MARKER =
  /probe_status|probe_error|could not be (checked|determined|verified)|inspection_failed|probe_failed|undetermined|_unknown/i

async function collectSurfaceFiles(): Promise<string[]> {
  const files: string[] = []
  const walk = async (directory: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        await walk(path)
        continue
      }
      if (!entry.name.endsWith('.ts')) continue
      if (/\.(test|spec)\.ts$/.test(entry.name)) continue
      files.push(path)
    }
  }
  for (const root of SURFACE_ROOTS) await walk(resolve(coreRoot, root))
  return files.sort()
}

/** Returns the body of every `catch` block in `source`, with the offset it starts at. */
function catchBlocks(source: string): Array<{ body: string; offset: number }> {
  const blocks: Array<{ body: string; offset: number }> = []
  const opener = /catch\s*(\([^)]*\))?\s*\{/g
  let match: RegExpExecArray | null
  while ((match = opener.exec(source)) !== null) {
    const start = opener.lastIndex - 1
    let depth = 0
    let end = start
    for (let index = start; index < source.length; index += 1) {
      const character = source[index]
      if (character === '{') depth += 1
      else if (character === '}') {
        depth -= 1
        if (depth === 0) {
          end = index
          break
        }
      }
    }
    blocks.push({ body: source.slice(start, end + 1), offset: start })
  }
  return blocks
}

/** Nearest preceding function declaration — a stable id where a line number is not. */
function enclosingFunctionName(source: string, offset: number): string {
  const declarations = [
    ...source.slice(0, offset).matchAll(/(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)/g),
  ]
  return declarations.at(-1)?.[1] ?? '(anonymous)'
}

/**
 * Promise-chain catches do not have a JavaScript `catch { ... }` block, so the structural walker
 * above cannot see them. This detector covers the equally dangerous shorthand used by readiness
 * calls: `.catch(() => false)` and `.catch(() => [])` turn "the probe threw" into a confidently
 * negative answer without leaving any determinacy marker behind.
 */
function collapsingPromiseReadinessCatches(
  source: string
): Array<{ offset: number; fallback: 'false' | '[]' }> {
  if (
    !/\.catch\(\s*\(\s*\)\s*=>\s*(?:false|\[\])\s*\)/.test(source) ||
    !/\b(?:getAvailableProviders|get[A-Za-z0-9]*Readiness)\s*\(/.test(source)
  ) {
    return []
  }

  const file = ts.createSourceFile('surface.ts', source, ts.ScriptTarget.Latest, true)
  const matches: Array<{ offset: number; fallback: 'false' | '[]' }> = []

  const includesReadinessCall = (node: ts.Node): boolean => {
    if (ts.isCallExpression(node)) {
      const called = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : ts.isIdentifier(node.expression)
          ? node.expression.text
          : ''
      if (called === 'getAvailableProviders' || /^get[A-Za-z0-9]*Readiness$/.test(called)) {
        return true
      }
    }
    return node.getChildren(file).some(includesReadinessCall)
  }

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'catch' &&
      includesReadinessCall(node.expression.expression)
    ) {
      const handler = node.arguments[0]
      if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) {
        const body = handler.body
        const fallback =
          body.kind === ts.SyntaxKind.FalseKeyword
            ? 'false'
            : ts.isArrayLiteralExpression(body) && body.elements.length === 0
              ? '[]'
              : null
        if (fallback) matches.push({ offset: node.getStart(file), fallback })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return matches
}

describe('CHAT-018: a readiness probe must report that it could not answer', () => {
  it('never collapses "could not determine" into "not ready" on the chat capability surface', async () => {
    const files = await collectSurfaceFiles()

    // A scan that silently matches nothing passes vacuously. This lower bound is a smoke alarm on
    // the walker itself, not a meaningful count.
    expect(files.length).toBeGreaterThan(200)

    const suppressing: Array<{ id: string; marked: boolean }> = []
    for (const file of files) {
      const source = await readFile(file, 'utf8')
      const relativePath = relative(coreRoot, file).split('\\').join('/')
      for (const block of catchBlocks(source)) {
        if (!SUPPRESSING_DECISION.test(block.body)) continue
        suppressing.push({
          id: `readiness-probe-collapse:${relativePath}:${enclosingFunctionName(source, block.offset)}`,
          marked: UNDETERMINED_MARKER.test(block.body),
        })
      }
    }

    // Control: if the walker or the detector stops finding the correctly-marked probes, the arm has
    // become blind and its silence means nothing.
    expect(
      suppressing.filter((entry) => entry.marked).length,
      'The detector found no correctly-marked readiness probe. It is no longer measuring anything.'
    ).toBeGreaterThanOrEqual(4)

    for (const entry of suppressing) {
      expectInvariant(
        entry.id,
        entry.marked,
        'This catch block withdraws a capability without saying that the probe failed to answer. ' +
          'A caller cannot separate "not ready" from "could not determine", so a transient fault ' +
          'and a deployment decision look identical. Emit a probe status or an unavailable reason ' +
          'naming the failure to determine.'
      )
    }

    // Every pin in this arm must correspond to a block the scan actually visited; a pin whose file
    // was renamed away would otherwise sit here forever, protecting nothing.
    const scanned = new Set(suppressing.map((entry) => entry.id))
    for (const id of PINNED_VIOLATIONS.keys()) {
      if (!id.startsWith('readiness-probe-collapse:')) continue
      expect(
        scanned.has(id),
        `CHAT-018: pinned violation "${id}" was not found by the scan at all. The file or function ` +
          'was renamed or removed. Re-point or delete the pin.'
      ).toBe(true)
    }
  }, 60_000)

  it('recognizes a disabled gate-state assignment inside catch as a suppressing decision', () => {
    expect(SUPPRESSING_DECISION.test("catch { state = 'disabled' }")).toBe(true)
    expect(UNDETERMINED_MARKER.test("catch { state = 'disabled' }")).toBe(false)
  })

  it('rejects Promise catches that collapse readiness to false or an empty provider list', async () => {
    expect(
      collapsingPromiseReadinessCatches(
        'getPublicWebReadiness(ctx).catch(() => false); search.getAvailableProviders(ctx).catch(() => [])'
      ).map((match) => match.fallback)
    ).toEqual(['false', '[]'])
    expect(
      collapsingPromiseReadinessCatches(
        'Promise.all([getPublicWebReadiness(ctx), rollout.isExecutionAllowed(ctx).catch(() => false)])'
      )
    ).toEqual([])

    const violations: Array<{ id: string; detail: string }> = []
    for (const file of await collectSurfaceFiles()) {
      const source = await readFile(file, 'utf8')
      const relativePath = relative(coreRoot, file).split('\\').join('/')
      for (const match of collapsingPromiseReadinessCatches(source)) {
        const location = `${relativePath}:${enclosingFunctionName(source, match.offset)}`
        violations.push({
          id: `readiness-promise-collapse:${location}:${match.fallback}`,
          detail: `${location} -> ${match.fallback}`,
        })
      }
    }

    const scanned = new Set(violations.map((entry) => entry.id))
    const unpinned = violations.filter((entry) => !PINNED_VIOLATIONS.has(entry.id))
    expect(
      unpinned,
      `CHAT-018 violated. Promise readiness catches collapsed a failed probe into a negative ` +
        `decision: ${unpinned.map((entry) => entry.detail).join(', ')}. Return a typed undetermined ` +
        'state so downstream consumers can keep the capability available-unverified and recheck at execution.'
    ).toEqual([])

    for (const [id, pin] of PINNED_VIOLATIONS) {
      if (!id.startsWith('readiness-promise-collapse:')) continue
      expect(
        scanned.has(id),
        `CHAT-018: pinned Promise violation "${id}" was not found by the scan. Delete or re-point ` +
          `the stale pin. Pin text: ${pin}`
      ).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------------------------
// Arm 2 and 3 — a budget-bounded capability surface must say what it dropped, and must not drop a
// key its documented consumer reads.
// ---------------------------------------------------------------------------------------------

function truncationForcingCapability(index: number): Record<string, unknown> {
  return {
    id: `pinned.capability.${index}`,
    version: '1.0.0',
    provider: `provider-${index % 5}`,
    purpose: 'Expose one bounded connected capability to the model runtime for this fixture.',
    when_to_use: 'Use only when the matching connected resource is the correct source.',
    when_not_to_use: 'Do not use as a substitute for an internal prepared read.',
    entities: ['invoice', 'contact'],
    modes: ['search', 'get'],
    available: true,
    unavailable_reason: null,
    source_modes: ['live'],
    connection: {
      id: `connection-${index}`,
      display_name: `Connected system ${index}`,
      base_host: `system-${index}.example.test`,
      status: 'connected',
    },
    resource: {
      id: `resource-${index}`,
      resource_key: `resource_${index}`,
      display_name: `Resource ${index}`,
    },
    coverage: { cached_record_count: index, latest_sync_status: 'succeeded' },
  }
}

/** The raw snapshot shape the bounding step consumes, with a live-shaped brief capability. */
function snapshotWithCapabilities(count: number): Record<string, unknown> {
  const internal = (id: string) => ({
    id,
    version: '1.0.0',
    available: true,
    unavailable_reason: null,
    profiles: [],
    coverage: { ready: true },
  })
  return {
    schema: 'sara.toolbroker.capability-snapshot.v1',
    capabilities: Array.from({ length: count }, (_, index) => truncationForcingCapability(index)),
    connector_catalog: [],
    email_intelligence: internal('sara.email_intelligence.signals'),
    opportunity_research: internal('opportunity.research'),
    source_chain: internal('sara.source_chain.trace'),
    evidence_dossier_create: internal('case.research'),
    source_summary_create: internal('toolbroker.brief'),
    memory_firewall: internal('memory.firewall'),
    errors: [],
  }
}

describe('CHAT-018: a budget-bounded capability surface must name what it withheld', () => {
  it('identifies the capabilities the byte budget evicted, not only how many', () => {
    const manifest = buildBoundedToolBrokerModelManifest(snapshotWithCapabilities(120), [])

    // The fixture must actually reach the cliff, or the assertion below is about nothing.
    expect(modelManifestByteLength(manifest)).toBeLessThanOrEqual(
      MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES
    )
    expect(
      manifest.manifest_truncated,
      'The fixture no longer forces truncation, so this arm proves nothing. Raise the capability count.'
    ).toBe(true)
    expect(Number(manifest.omitted_capability_count)).toBeGreaterThan(0)

    const namesOmissions = Object.entries(manifest).some(
      ([key, value]) =>
        /^omitted_[a-z_]*(ids|keys|refs|capabilities)$/.test(key) && Array.isArray(value)
    )

    expectInvariant(
      'bounded-manifest:omission-identity',
      namesOmissions,
      `The manifest reports omitted_capability_count=${String(manifest.omitted_capability_count)} ` +
        'but no key naming which capabilities were evicted. A reader — the model included — cannot ' +
        'distinguish a capability the budget dropped from one that does not exist, so the agent ' +
        'improvises a worse route and the answer reads like a considered decision.'
    )
  })

  it('keeps every top-level manifest key the chat prompt reads', async () => {
    // Derived from the consumer rather than hard-coded: if the prompt starts or stops reading a
    // key, this arm follows it instead of going quietly out of date.
    const promptSource = await readFile(
      resolve(coreRoot, 'src/ai-employees/canonical/sources/chat/prompt.ts'),
      'utf8'
    )
    // The opening parenthesis is load-bearing. `prompt.ts` gained
    // `renderToolBrokerManifestProvenance`, whose name has this one as a prefix and which is
    // declared first; a bare `indexOf` therefore anchored on the provenance helper and sliced its
    // body instead. The arm still passed its own existence check and then measured three keys that
    // belong to a different function -- the detector silently measuring the wrong thing, which is
    // the failure mode this whole file exists to catch. Measured 2026-09-04.
    const renderStart = promptSource.indexOf('function renderToolBrokerManifest(')
    expect(
      renderStart,
      'renderToolBrokerManifest no longer exists in prompt.ts. This arm no longer knows who the ' +
        'consumer is; re-point it before trusting its silence.'
    ).toBeGreaterThan(-1)
    const afterStart = promptSource.slice(renderStart)
    const renderEnd = afterStart.search(/\nfunction |\nexport /)
    const renderBody = renderEnd < 0 ? afterStart : afterStart.slice(0, renderEnd)

    const readKeys = [
      ...new Set(
        [...renderBody.matchAll(/\bmanifest\??\.([a-zA-Z_][a-zA-Z0-9_]*)/g)].map(
          (match) => match[1] as string
        )
      ),
    ].sort()

    // Control: the extraction must find something, and must find the key we measured live.
    expect(readKeys.length).toBeGreaterThan(0)
    expect(readKeys).toContain('capabilities')

    // The untruncated case. Nothing is over budget here, so no key has any excuse to disappear.
    const manifest = buildBoundedToolBrokerModelManifest(snapshotWithCapabilities(2), [])
    expect(manifest.manifest_truncated).toBe(false)

    for (const key of readKeys) {
      expectInvariant(
        `bounded-manifest:consumer-key-survives:${key}`,
        Object.hasOwn(manifest, key),
        `prompt.ts reads manifest.${key}, and the bounding step does not emit it. The prompt ` +
          'renders the capability as unavailable while it is live — "unknown" rendered as "absent".'
      )
    }
  })
})
