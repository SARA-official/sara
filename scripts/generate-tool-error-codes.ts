/** pnpm exec tsx scripts/generate-tool-error-codes.ts [--check] */
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXECUTION_TOOL_ERROR_TABLES } from '../apps/core/src/ai-employees/canonical/tools/executor/executionToolErrors'

export const metadataPath = fileURLToPath(new URL('../apps/core/src/ai-employees/canonical/tools/metadata.ts', import.meta.url))
export const internalToolMetadataPaths = {
  planner_report: fileURLToPath(new URL('../apps/core/src/toolbroker/writes/PlannerReportCapability.ts', import.meta.url)),
  user_info_send: fileURLToPath(new URL('../apps/core/src/toolbroker/writes/SaraInfoCapability.ts', import.meta.url)),
  my_background_work_stop: fileURLToPath(new URL('../apps/core/src/toolbroker/writes/BackgroundStopCapability.ts', import.meta.url)),
}

function generatedCodes(tool: string): string {
  const rows = EXECUTION_TOOL_ERROR_TABLES[tool]
  if (!rows) throw new Error(`Missing error table for ${tool}`)
  const codes = rows.map(row => row.code).sort()
  if (new Set(codes).size !== codes.length) throw new Error(`Duplicate error code for ${tool}`)
  return `[${codes.map(code => `'${code}'`).join(', ')}]`
}

export function generateToolErrorCodes(source: string): string {
  for (const tool of Object.keys(EXECUTION_TOOL_ERROR_TABLES)) {
    const pattern = new RegExp(`(  ${tool}: \\{[\\s\\S]*?\\berror_codes: )\\[[^\\]]*\\]`, 'g')
    const matches = [...source.matchAll(pattern)]
    // Legacy aliases and registered internal writes do not have a metadataMap entry.
    if (!matches.length) continue
    if (matches.length !== 1) throw new Error(`Expected exactly one error_codes field for ${tool}`)
    source = source.replace(pattern, (_match, prefix: string) => `${prefix}${generatedCodes(tool)}`)
  }
  return source
}

export function generateInternalToolErrorCodes(tool: string, source: string): string {
  const pattern = /(\berror_codes:\s*)\[[^\]]*\]/g
  if ([...source.matchAll(pattern)].length !== 1) throw new Error(`Expected one internal metadata error_codes field for ${tool}`)
  return source.replace(pattern, (_match, prefix: string) => `${prefix}${generatedCodes(tool)}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targets = [
    { path: metadataPath, generate: generateToolErrorCodes },
    ...Object.entries(internalToolMetadataPaths).map(([tool, path]) => ({ path,
      generate: (source: string) => generateInternalToolErrorCodes(tool, source) })),
  ]
  for (const { path, generate } of targets) {
    const before = readFileSync(path, 'utf8')
    const generated = generate(before)
    if (process.argv.includes('--check')) {
      if (before !== generated) throw new Error(`Tool error_codes drift in ${path}: run pnpm exec tsx scripts/generate-tool-error-codes.ts`)
    } else if (before !== generated) writeFileSync(path, generated)
  }
  console.log(process.argv.includes('--check') ? 'Tool error_codes match their tables.' : 'Generated tool error_codes from execution tables.')
}
