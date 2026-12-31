/**
 * PPW-402 renderer registry — the single lookup seam between the render worker (S4) and the
 * format adapters (S5 diagrams/charts, S6 documents, S7 presentations).
 *
 * The adapter contract itself lives in `../ports` (the only cross-slice coupling surface, per
 * the S4-S9 contract): this module re-exports those types word-for-word and holds nothing but
 * the registration map. Adapter files never import this module; the composition root wires
 * every adapter through `registerRenderer` exactly once, and the worker consumes only
 * `getRenderer`. A `null` lookup is a real render outcome (`RENDERER_MISSING`), not a crash.
 */
import type { ArtifactType, OutputFormat } from '../types'
import type { RenderInput, RenderedBytes, RendererAdapter } from '../ports'

export type { RenderInput, RenderedBytes, RendererAdapter } from '../ports'

const rendererRegistry = new Map<string, RendererAdapter>()

/**
 * Registers one adapter under its `key`. Re-registering the same key replaces the previous
 * adapter (deployment reloads must stay idempotent); registering the same key for a different
 * adapter object fails loudly so a wiring bug cannot shadow a working renderer silently.
 */
export function registerRenderer(adapter: RendererAdapter): void {
  const existing = rendererRegistry.get(adapter.key)
  if (existing && existing !== adapter) {
    throw new Error(
      `Renderer key "${adapter.key}" is already registered by a different adapter; refusing to shadow it.`
    )
  }
  rendererRegistry.set(adapter.key, adapter)
}

/** The adapter owning (type, format), or null when nothing supports the pair (RENDERER_MISSING). */
export function getRenderer(type: ArtifactType, format: OutputFormat): RendererAdapter | null {
  for (const adapter of rendererRegistry.values()) {
    if (adapter.supports(type, format)) return adapter
  }
  return null
}

/** Test seam: drops the whole registry so unit tests never leak adapters across cases. */
export function clearRendererRegistry(): void {
  rendererRegistry.clear()
}
