# Semantic Memory settings

`/settings/semantic-memory` is the canonical workspace settings surface for effective source
policy and automatic contact creation.

The source-scope panel shows saved settings and knowledge intake. The automatic contact creation
panel reads `/api/settings/contact-creation` and lets authorized workspace administrators change
whether SARA creates people and companies from mail, research, documents and questions. It is on
by default. Saves use the server revision and an idempotency key; conflicts reload the current
value and show a toast. Read-only users see the saved value with the switch disabled.
