/**
 * For `onOpenAutoFocus` of a dialog. Radix focuses the first control and selects the whole text of an input, so the next
 * key would replace a prefilled value. The focus stays, the selection does not happen and the cursor stands at the end.
 * A handler that moves the focus itself (`preventDefault`) keeps full control; a read-only field may be selected.
 */
export function focusWithoutSelection(event: Event): void {
  const container = event.currentTarget
  if (event.defaultPrevented || !(container instanceof HTMLElement)) return
  const fields = [...container.querySelectorAll('input')].filter((field) => !field.readOnly)
  // Radix focuses right after this event, in the same task. The own property hides `select` just for that call.
  for (const field of fields) field.select = () => undefined
  queueMicrotask(() => {
    for (const field of fields) Reflect.deleteProperty(field, 'select')
    const focused = fields.find((field) => field === field.ownerDocument.activeElement)
    try {
      focused?.setSelectionRange(focused.value.length, focused.value.length)
    } catch {
      // email, number and date fields have no settable cursor; without a selection nothing is lost there.
    }
  })
}
