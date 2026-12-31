import { SARA_LOOKING_CLIP, SARA_THINKING_CLIP, SARA_TYPING_CLIP } from '@/lib/sara-portrait'

/**
 * The clips of the stage, kept in memory: once they are there no jump between two scenes needs the
 * network. The files are immutable, so a device downloads them once.
 */
const SOURCES = [SARA_THINKING_CLIP.src, SARA_LOOKING_CLIP.src, SARA_TYPING_CLIP.src] as const
const ready = new Map<string, string>()
let loading: Promise<void> | null = null

async function keep(source: string): Promise<void> {
  const response = await fetch(source)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  ready.set(source, URL.createObjectURL(await response.blob()))
}

/** Loads both clips once per tab. A failure costs nothing: the stage then plays from the address. */
export function preloadStageClips(): Promise<void> {
  loading ??= Promise.all(SOURCES.map(keep)).then(
    () => undefined,
    () => {
      loading = null
    }
  )
  return loading
}

/** The clip in memory, or its address while it is not there yet. */
export function stageClipSource(source: string): string {
  return ready.get(source) ?? source
}
