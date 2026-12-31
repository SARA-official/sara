/** Small ordered-XML helpers. Untouched package parts are never parsed and rewritten. */
import { posix } from 'node:path'
import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser'
import type { TemplateZipInstance } from './templateZip'

export type NativeXmlNode = Record<string, unknown>
const options = {
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
}
const parser = new XMLParser(options)
const builder = new XMLBuilder({ ...options, suppressEmptyNode: true })

export function parseNativeXml(xml: string): NativeXmlNode[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) {
    throw new Error('Native PowerPoint part contains invalid or unsupported XML.')
  }
  return parser.parse(xml) as NativeXmlNode[]
}

export function buildNativeXml(nodes: NativeXmlNode[]): string {
  return builder.build(nodes) as string
}

export function xmlName(node: NativeXmlNode): string {
  return Object.keys(node).find((key) => key !== ':@') ?? ''
}
export function xmlChildren(node: NativeXmlNode | undefined): NativeXmlNode[] {
  if (!node) return []
  const value = node[xmlName(node)]
  return Array.isArray(value) ? value as NativeXmlNode[] : []
}
export function xmlChild(node: NativeXmlNode | undefined, name: string): NativeXmlNode | undefined {
  return xmlChildren(node).find((child) => xmlName(child) === name)
}
export function xmlPath(node: NativeXmlNode | undefined, ...names: string[]): NativeXmlNode | undefined {
  return names.reduce<NativeXmlNode | undefined>((current, name) => xmlChild(current, name), node)
}
export function xmlFind(node: NativeXmlNode | undefined, name: string): NativeXmlNode | undefined {
  if (!node) return undefined
  if (xmlName(node) === name) return node
  for (const child of xmlChildren(node)) {
    const found = xmlFind(child, name)
    if (found) return found
  }
  return undefined
}
export function xmlAttr(node: NativeXmlNode | undefined, name: string): string | undefined {
  const attrs = node?.[':@'] as Record<string, unknown> | undefined
  const value = attrs?.[`@_${name}`]
  return value === undefined ? undefined : String(value)
}
export function xmlSetAttr(node: NativeXmlNode, name: string, value: string | number): void {
  const attrs = (node[':@'] ??= {}) as Record<string, unknown>
  attrs[`@_${name}`] = String(value)
}
export function xmlElement(name: string, attrs: Record<string, string | number> = {}, children: NativeXmlNode[] = []): NativeXmlNode {
  const node: NativeXmlNode = { [name]: children }
  for (const [key, value] of Object.entries(attrs)) xmlSetAttr(node, key, value)
  return node
}
export function xmlClone(node: NativeXmlNode): NativeXmlNode {
  return structuredClone(node)
}
export function xmlReplaceChild(node: NativeXmlNode, name: string, replacement: NativeXmlNode): void {
  const children = xmlChildren(node)
  const index = children.findIndex((child) => xmlName(child) === name)
  if (index < 0) children.push(replacement)
  else children[index] = replacement
}
export function xmlRoot(nodes: NativeXmlNode[], name: string): NativeXmlNode {
  const root = nodes.find((node) => xmlName(node) === name)
  if (!root) throw new Error(`Native PowerPoint part is missing ${name}.`)
  return root
}
export async function readNativePart(zip: TemplateZipInstance, path: string): Promise<string> {
  const part = zip.files[path]
  if (!part || part.dir) throw new Error(`Native PowerPoint part is missing: ${path}.`)
  return part.async('string')
}
export function nativeRelsPath(path: string): string {
  return posix.join(posix.dirname(path), '_rels', `${posix.basename(path)}.rels`)
}
export function nativeTarget(path: string, target: string): string {
  const resolved = target.startsWith('/') ? posix.normalize(target.slice(1)) : posix.normalize(posix.join(posix.dirname(path), target))
  if (resolved.startsWith('../') || resolved.includes('\\') || resolved.includes('\0')) throw new Error('Invalid native PowerPoint relationship target.')
  return resolved
}
export interface NativeRelationship { id: string; type: string; target: string; external: boolean }
export async function nativeRelationships(zip: TemplateZipInstance, part: string): Promise<NativeRelationship[]> {
  const rels = zip.files[nativeRelsPath(part)]
  if (!rels) return []
  const root = xmlRoot(parseNativeXml(await rels.async('string')), 'Relationships')
  return xmlChildren(root).filter((node) => xmlName(node) === 'Relationship').map((node) => ({
    id: xmlAttr(node, 'Id') ?? '', type: xmlAttr(node, 'Type') ?? '',
    external: xmlAttr(node, 'TargetMode') === 'External', target: xmlAttr(node, 'Target') ?? '',
  }))
}
export function nativePlaceholder(shape: NativeXmlNode): { idx: number; type: string; name: string } | undefined {
  const ph = xmlFind(shape, 'p:ph')
  if (!ph) return undefined
  const idx = Number(xmlAttr(ph, 'idx') ?? 0)
  if (!Number.isInteger(idx) || idx < 0) throw new Error('Invalid native PowerPoint placeholder index.')
  return { idx, type: xmlAttr(ph, 'type') ?? 'obj', name: xmlAttr(xmlFind(shape, 'p:cNvPr'), 'name') ?? '' }
}
