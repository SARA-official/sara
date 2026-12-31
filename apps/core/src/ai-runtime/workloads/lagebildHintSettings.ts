import { LAGEBILD_JUDGMENT_INSTRUCTIONS } from './lagebildHintInstructions'
import { LAGEBILD_HINT_COMPOSITION_INSTRUCTION } from './lagebildHintComposition'
/** Whitelist the effective instructions; never expose arbitrary runtime flags through a DTO. */
export function hintInstructionFlags(workload: string, flags: Record<string, unknown>) {
  if (workload === 'lagebild.hint_semantics')
    return {
      instructions:
        typeof flags.instructions === 'string' && flags.instructions.trim()
          ? flags.instructions
          : LAGEBILD_HINT_COMPOSITION_INSTRUCTION,
    }
  const configured =
    flags.judgment_instructions && typeof flags.judgment_instructions === 'object'
      ? (flags.judgment_instructions as Record<string, unknown>)
      : {}
  return {
    judgment_instructions: Object.fromEntries(
      Object.entries(LAGEBILD_JUDGMENT_INSTRUCTIONS).map(([key, value]) => [
        key,
        typeof configured[key] === 'string' && String(configured[key]).trim()
          ? configured[key]
          : value,
      ])
    ),
  }
}
