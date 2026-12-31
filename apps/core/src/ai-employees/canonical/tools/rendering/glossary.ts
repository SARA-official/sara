import { escapeXml } from '../../sources/shared/xml'
export interface CanonicalAgentToolGlossaryItem {
  name: string
  description: string
}


export function renderCanonicalAgentToolGlossary(
  tools: CanonicalAgentToolGlossaryItem[],
  orderedNames?: string[]
): string[] {
  if (!tools.length) return []
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const requestedOrder = orderedNames ?? []
  const orderedTools = requestedOrder.length
    ? [
        ...requestedOrder
          .map((name) => byName.get(name))
          .filter((tool): tool is CanonicalAgentToolGlossaryItem => Boolean(tool)),
        ...tools.filter((tool) => !requestedOrder.includes(tool.name)),
      ]
    : tools

  return [
    '# Tool glossary',
    '<tool_glossary>',
    ...orderedTools.flatMap((tool) => [
      `  <tool name="${escapeXml(tool.name)}">`,
      `    ${escapeXml(tool.description)}`,
      '  </tool>',
    ]),
    '</tool_glossary>',
  ]
}
