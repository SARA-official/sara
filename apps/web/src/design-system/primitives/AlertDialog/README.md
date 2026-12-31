# AlertDialog

The content API requires consumer-owned slots for an explicit verb, target identity, consequence,
cancel label, and confirmation label. The primitive never invents destructive copy.

Escape, an outside tap or click and the cancel button all do the same: they cancel and never invoke
`onConfirm`. Focus returns to the trigger, or, for a dialog opened through `open`, to the element that had it.
While `confirmLoading` runs, Escape is blocked like both buttons and the outside tap. Owner's decision of 2026-12-29;
before that Escape did nothing here.

A confirmation that destroys nothing may use one `description` instead of verb, target and consequence, and
`confirmTone="primary"`. `confirmLoading` shows the running action and blocks both buttons and the outside tap. Call `event.preventDefault()` in
`onConfirm` to keep the dialog open until the action answered.
