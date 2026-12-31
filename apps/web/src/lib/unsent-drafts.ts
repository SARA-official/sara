/**
 * Text somebody has written and not sent or saved yet, kept in this browser. Every key names the
 * person, so nobody else gets the text after signing in.
 */
const DRAFTS = /^sara\.(?:chat\.mobile-drafts\.v1:|workflow\.builder\.draft\.[0-9a-f-]{36}\.)/u

export const automationDraftKey = (userId: string, automationId: string) =>
  `sara.workflow.builder.draft.${userId}.${automationId}`

export const isDraftKey = (key: string) => DRAFTS.test(key)
