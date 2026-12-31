/**
 * The audio-presentation face of the neutral fit module.
 *
 * The measurement, the deterministic continuation split and the capacity generator moved to
 * `artifacts/render/presentationFitRepair.ts` because `artifact_create` — the chat tool a
 * presentation written from pasted TEXT arrives through — has to do the same thing before it
 * stores a spec, and two copies of a fit rule would drift. Nothing here is audio-specific any
 * more; this module only keeps the job's import paths and the historical constant name working.
 */
export {
  PRESENTATION_FIT_SPLIT_ROUNDS as AUDIO_PRESENTATION_FIT_SPLIT_ROUNDS,
  capacityInstruction,
  continuationTitle,
  condenseOverflowingSlides,
  measureCapacity,
  probeText,
  presentationTextExcerpt,
  repairOverflowingSlides,
  splitSlide,
} from '../../artifacts/render/presentationFitRepair'
export type {
  FitMeasure,
  FitMeasureMany,
  FitRepairResult,
  MeasuredCapacity,
} from '../../artifacts/render/presentationFitRepair'
