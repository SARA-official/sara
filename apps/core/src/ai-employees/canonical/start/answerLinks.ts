// The links of an earlier answer name their record by its sign, such as [title](Note_1). A sign works as a reference and as
// a link of the next answer. The address of the app would reach the model as a stand-in that says nothing.
import { recordAt } from '../session/recordHref'
import { createRecordHandles } from '../session/recordHandles'

const TARGET = /\]\(<?(\/[^\s()<>]+)>?\)/g

/** The records these texts link to, in the order they appear. */
export const linkedRecords = (texts: readonly (string | null | undefined)[]) =>
  texts.flatMap(text => [...(text ?? '').matchAll(TARGET)].flatMap(match => recordAt(match[1]!) ?? []))

/** `refs` is the same list, in the same order, that gives the turn its signs. */
export function linksAsSigns(text: string, refs: readonly string[]): string {
  return signLinks(refs)(text)
}

export function signLinks(refs: readonly string[]) {
  const { label } = createRecordHandles(() => undefined), signs = new Map<string, string>()
  for (const ref of refs) signs.set(ref, label(ref))
  return (text: string) => text.replace(TARGET, (link, href: string) => {
    const sign = signs.get(recordAt(href) ?? '')
    return sign ? '](' + sign.replaceAll(' ', '_') + ')' : link
  })
}
