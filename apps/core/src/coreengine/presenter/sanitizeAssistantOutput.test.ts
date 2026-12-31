import { describe, expect, test } from 'vitest'
import { sanitizeAssistantOutput, sanitizeAssistantPresentationText } from './sanitizeAssistantOutput'

describe('sanitizeAssistantOutput', () => {
  test('blocks tool-call markup when no executed tool result exists', () => {
    const result = sanitizeAssistantOutput({
      responseText:
        'I will run a tool.\n<tool_call><tool_name>timeline_query</tool_name><command>{"limit":5}</command></tool_call>',
      hasExecutedToolResult: false,
    })

    expect(result.corrected).toBe(true)
    expect(result.responseText).toBe('I will run a tool.')
  })

  test('falls back to blocker text when response only contains fake tool markup', () => {
    const result = sanitizeAssistantOutput({
      responseText:
        '<tool_call><tool_name>timeline_query</tool_name><command>{"limit":5}</command></tool_call>',
      hasExecutedToolResult: false,
    })

    expect(result.corrected).toBe(true)
    expect(result.responseText).toContain('Tool-call markup was blocked')
  })

  test('allows tool-call markup when a tool result exists', () => {
    const source =
      'I will run a tool.\n<tool_call><tool_name>timeline_query</tool_name><command>{"limit":5}</command></tool_call>'
    const result = sanitizeAssistantOutput({
      responseText: source,
      hasExecutedToolResult: true,
    })

    expect(result.corrected).toBe(false)
    expect(result.responseText).toBe(source)
  })

  test('blocks pseudo tool tags like timeline_query when no tool result exists', () => {
    const result = sanitizeAssistantOutput({
      responseText: "I'll search.\n<timeline_query>{}</timeline_query>",
      hasExecutedToolResult: false,
    })

    expect(result.corrected).toBe(true)
    expect(result.responseText).toBe("I'll search.")
  })

  test('blocks pseudo tool json code blocks when no tool result exists', () => {
    const result = sanitizeAssistantOutput({
      responseText: `I checked.\n\n\`\`\`json\n{"query":"task list content data","filters":[]}\n\`\`\``,
      hasExecutedToolResult: false,
    })

    expect(result.corrected).toBe(true)
    expect(result.responseText).toBe('I checked.')
  })

  test('blocks inline pseudo tool json object when no tool result exists', () => {
    const result = sanitizeAssistantOutput({
      responseText: '{"query":"from current events","filters":[],"memory":{}}',
      hasExecutedToolResult: false,
    })

    expect(result.corrected).toBe(true)
    expect(result.responseText).toContain('Tool-call markup was blocked')
  })
})

describe('sanitizeAssistantPresentationText', () => {
  test('4.21 preserves source language in prose, quotes, subjects, titles and file names', () => {
    const words = 'selected paid features; ignored failed completed urgent cancelled partial review todo backlog tentative inactive sent created draft'
    for (const text of [words, `„${words}; chat.source_fact; Europe/Vienna; has_more=false“`,
      `"${words}; status: paid"`, `'${words}; in_progress'`, `“${words}”`, `‘${words}’`,
      'Betreff: selected paid features in_progress', 'Subject: has_more=false',
      '**Titel:** chat.source_fact in_progress', 'Title: Europe/Vienna',
      '# in_progress', '> has_more=false', '[in_progress](https://example.test/a)',
      'in_progress.csv paid.pdf chat.source_fact.txt', '`selected paid features in_progress`',
      '„Outer "paid in_progress" title“', '„https://example.test/paid in_progress“']) {
      expect(sanitizeAssistantPresentationText(text).responseText).toBe(text)
    }
    expect(sanitizeAssistantPresentationText("I'll review the paid features; it's not completed.").responseText)
      .toBe("I'll review the paid features; it's not completed.")
  })

  test('4.21 localizes only explicit enums and internal identifiers outside source literals', () => {
    expect(sanitizeAssistantPresentationText('`paid`; status: failed; in_progress; chat.source_fact; Europe/Vienna; "paid in_progress"').responseText)
      .toBe('`bezahlt`; status: fehlgeschlagen; in Arbeit; gespeicherte Aussage; Wiener Zeit; "paid in_progress"')
    expect(sanitizeAssistantPresentationText('#M5', { handleLabels: { '#M5': 'in_progress selected paid features' } }).responseText)
      .toBe('in_progress selected paid features')
  })

  test('renders the Owner priority disclosure in German while preserving English and source paths', () => {
    expect(sanitizeAssistantPresentationText('Priorität: urgent; Status: review; draft').responseText)
      .toBe('Priorität: dringend; Status: in Prüfung; draft')
    expect(sanitizeAssistantPresentationText('Priority: urgent; draft', { language: 'en' }).responseText)
      .toBe('Priority: urgent; draft')
    expect(sanitizeAssistantPresentationText('urgent.pdf https://example.test/urgent').responseText)
      .toBe('urgent.pdf https://example.test/urgent')
  })

  test('renders Batch H tool/status disclosures with literal German labels, preserving counts and URLs', () => {
    const hint = 'Controlled external-change proposals require explicit write access on a verified uConnector connection and a ready governed write runtime.'
    const text = 'moco.invoice.semantic; crm.deal.search; connected_change_propose; omitted_count=1; amount: 57.20; partial, completed, failed. ' + hint
    expect(sanitizeAssistantPresentationText(text).responseText).toBe(
      'Moco-Rechnungslesung; Deal-Suche; Änderungsvorschlag; ausgelassene Einträge=1; Betrag: 57.20; partial, completed, failed. ' +
      hint)
    expect(sanitizeAssistantPresentationText(text, { language: 'en' }).responseText).toContain(hint)
    const literal = 'mocoXinvoiceXsemantic; https://example.test/crm.deal.search?amount=1; completed.pdf'
    expect(sanitizeAssistantPresentationText(literal).responseText).toBe(literal)
  })
  test('translates Batch F invoice statuses and connector labels in German answer and Details prose', () => {
    expect(sanitizeAssistantPresentationText('Status `sent` … Entwürfe (`draft`); Status overdue, created, partially_paid; „open“; Status open.').responseText)
      .toBe('Status `versendet` … Entwürfe (`Entwurf`); Status überfällig, created, teilbezahlt; „open“; Status: offen.')
    expect(sanitizeAssistantPresentationText('Der Ressourcen-Observation nach existiert ein `deal list`-Zugriff.').responseText)
      .toBe('Der Ressourcen-Beobachtung nach existiert ein `Deal-Liste`-Zugriff.')
  })

  test('keeps requested English and literal URLs/file names when translating known status labels', () => {
    expect(sanitizeAssistantPresentationText('Status `sent`, `draft`, overdue, created, partially_paid; `open`; deal list', { language: 'en' }).responseText)
      .toBe('Status `sent`, `draft`, overdue, created, partially paid; `open`; deal list')
    const literal = 'open source; https://example.test/sent?status=open; draft.csv; created.pdf'
    expect(sanitizeAssistantPresentationText(literal).responseText).toBe(literal)
  })
  test('resolves B4 reference leaks even inside inline backticks without exposing their handles', () => {
    const result = sanitizeAssistantPresentationText('Quellen: `#M5`, `#D1`/`#V1`, `#D3`/`#V3`.', {
      handleLabels: { '#M5': 'Mail von Winfred Bieger, 05.10.2026', '#D1': 'Angebot.pdf' },
    })
    expect(result.corrected).toBe(true)
    expect(result.responseText).toContain('Mail von Winfred Bieger, 05.10.2026')
    expect(result.responseText).toContain('Angebot.pdf')
    expect(result.responseText).not.toMatch(/#[A-Za-z]+\d+/)
    expect(result.responseText).toContain('Dokumentfassung')
  })

  test('translates explicit coverage values without turning incomplete into complete or absent', () => {
    const result = sanitizeAssistantPresentationText(
      'has_more=false; negative_claims_allowed=nein; complete_for_request=false; done=false.'
    )
    expect(result.responseText).toBe(
      'keine weitere Ergebnisseite gemeldet; Lesung belegt keine Abwesenheit; für die Anfrage unvollständig; noch nicht abgeschlossen.'
    )
  })

  test('keeps true/false meaning for fields reporting missing information', () => {
    expect(sanitizeAssistantPresentationText('attendee_source_empty=true; missing_description_or_summary=false').responseText)
      .toBe('Teilnehmerquelle leer; keine fehlende Beschreibung oder Zusammenfassung gemeldet')
  })

  test('translates B4 raw statuses and internal field names in prose/Details', () => {
    const result = sanitizeAssistantPresentationText(
      'in_progress, backlog, todo, review, overdue; blocked_reason: Zeitfenster; next_action: nachlesen; attendee_source_empty.'
    )
    expect(result.responseText).toBe(
      'in Arbeit, backlog, todo, review, overdue; Grund der Einschränkung: Zeitfenster; nächster Schritt: nachlesen; leere Teilnehmerquelle.'
    )
  })

  test('translates quoted connector statuses and Pipedrive capability labels while preserving ordinary prose', () => {
    const text = 'Status overdue; andere Statuswerte wie „sent“, `created`, "partially_paid", `draft` und "open". Pipedrive: `deal list`-Zugriff; Resource Observation.'
    expect(sanitizeAssistantPresentationText(text).responseText)
      .toBe('Status überfällig; andere Statuswerte wie „sent“, `erstellt`, "partially_paid", `Entwurf` und "open". Pipedrive: `Deal-Liste`-Zugriff; Resource Observation.')
    expect(sanitizeAssistantPresentationText('open source').responseText).toBe('open source')
  })

  test('preserves business numbers while replacing explicitly labeled technical IDs', () => {
    expect(sanitizeAssistantPresentationText('deal_id=136, company_id=700000042, invoice_number=AR-2026-0431').responseText)
      .toBe('Dealnummer=136, Firma, Rechnungsnummer=AR-2026-0431')
  })

  test('resolves the B4 company key in parentheses to its known source name', () => {
    const text = "Muehlhof (company_id 700000042), Deal deal_id=136."
    const result = sanitizeAssistantPresentationText(text, {
      identifierLabels: { 'company_id:700000042': 'Muehlhof-media.com' },
    })
    expect(result.responseText).toBe('Muehlhof (Muehlhof-media.com), Deal Dealnummer=136.')
    expect(result.responseText).not.toContain('700000042')
    expect(result.responseText).not.toContain('company_id')
  })

  test('presents the same mail source in a streaming draft and its bound final answer', () => {
    const id = '11111111-1111-4111-8111-111111111111'
    const answer = (ref: string) => `12:38, Betreff „AW: Website“ (${ref}):\n> „Die Seite lädt nicht.“`
    for (const reference of ['broker_email_message_27', 'email_message:' + id]) {
      const result = sanitizeAssistantPresentationText(answer(reference), { identifierLabels: { [id]: 'AW: Website' } })
      expect(result.corrected).toBe(true)
      expect(result.responseText).toBe(answer('Mailquelle'))
      expect(sanitizeAssistantPresentationText(result.responseText).corrected).toBe(false)
    }
  })

  test('keeps link targets intact while presenting mail source captions and inline handles', () => {
    const id = '11111111-1111-4111-8111-111111111111'
    const href = `/chat?conversation=${id}&message=${id}`
    const text = `[email_message:${id}](${href}) | \`broker_email_thread_2\` | email_attachment:${id}.`
    expect(sanitizeAssistantPresentationText(text, { language: 'en' }).responseText)
      .toBe(`[email source](${href}) | \`email conversation\` | attachment.`)
  })

  test('keeps literal mail evidence, near matches and unrelated business identifiers intact', () => {
    const id = '11111111-1111-4111-8111-111111111111'
    const ref = `email_message:${id}`
    const text = [
      `Kennung ${id}, Subject „${ref}“, broker_email_message_3.csv`,
      `> Original ${ref} and broker_email_thread_9`,
      `https://example.test/?ref=${ref} contact+broker_email_message_2@example.test`,
      `My_broker_email_message_1; email_message:123; ${ref}:suffix; ${ref}0`,
      '```ts\nconst ref = broker_email_message_3\n```',
    ].join('\n')
    expect(sanitizeAssistantPresentationText(text, { preserveCodeBlocks: true }))
      .toEqual({ corrected: false, responseText: text })
  })

  test('removes only explicitly typed technical UUIDs and supports value-only source labels', () => {
    const uuid = '11111111-1111-4111-8111-111111111111'
    const text = `person_id=${uuid}; organization_id=91; Dealnummer 136; Kennung ${uuid}.`
    const result = sanitizeAssistantPresentationText(text, { identifierLabels: { [uuid]: 'Götz Meidorn' } })
    expect(result.responseText).toBe(`Götz Meidorn; Firma; Dealnummer 136; Kennung ${uuid}.`)
  })

  test('handles technical ID lists without touching business deal or document numbers', () => {
    const result = sanitizeAssistantPresentationText('user_ids=[12, 13]; deal_ids=[110,116,136]; identifier=700000042; customer_number=700000042')
    expect(result.responseText).toBe('Nutzer, Nutzer; Dealnummer=[110,116,136]; identifier=700000042; Kundennummer=700000042')
  })

  test('does not guess that an unrecognized custom field or unlabeled number is an internal key', () => {
    const result = sanitizeAssistantPresentationText('Beleg 700000042; public_reference_id=136; company_id=12.5; company_id=12.csv')
    expect(result.responseText).toContain('Beleg 700000042')
    expect(result.responseText).toContain('public reference (Kennung)=136')
    expect(result.responseText).toContain('12.5')
    expect(result.responseText).toContain('12.csv')
  })

  test('preserves URLs, RFC fragments and email addresses verbatim', () => {
    const text = 'https://www.rfc-editor.org/rfc/rfc9110.html#status.404 https://example.test/?company_id=12&status=in_progress mailto:next_action@example.test test+has_more@example.test'
    expect(sanitizeAssistantPresentationText(text)).toEqual({ corrected: false, responseText: text })
  })

  test('preserves explicitly requested fenced code while cleaning ordinary inline diagnostics', () => {
    const code = '```ts\nconst company_id = "#M5"; // in_progress\n```'
    const result = sanitizeAssistantPresentationText(`${code}\nDetails: \`done=false\`.`, { preserveCodeBlocks: true })
    expect(result.responseText).toBe(`${code}\nDetails: \`noch nicht abgeschlossen\`.`)
  })

  test('preserves quoted values in JSON as original content', () => {
    const text = '```json\n{"done":false,"company_id":136,"ref":"#M5"}\n```'
    expect(sanitizeAssistantPresentationText(text).responseText).toBe(text)
  })

  test('honors an explicitly English response instead of injecting German labels', () => {
    const text = 'email_message:#M5; done=false; in_progress; next_action: read.'
    expect(sanitizeAssistantPresentationText(text, { language: 'en' }).responseText)
      .toBe('email source; not completed yet; in progress; next step: read.')
  })

  test('leaves ordinary open-source discussion and unaffected prose intact', () => {
    const text = 'Das Open-Source-Projekt kostet 1.209,30 € pro Monat. Abschnitt 15.5.5 erklärt HTTP 404.'
    expect(sanitizeAssistantPresentationText(text)).toEqual({ corrected: false, responseText: text })
  })

  test('only translates open when explicitly reported as a raw status', () => {
    expect(sanitizeAssistantPresentationText('Status=open; open source').responseText).toBe('Status: offen; open source')
    expect(sanitizeAssistantPresentationText('Status: `open`').responseText).toBe('Status: `offen`')
  })

  test('preserves file names and source-marker-like user text', () => {
    const text = 'Datei review.md; Tabelle in_progress.csv; company_id.json; \u0000presentation0\u0000; https://example.test/has_more'
    expect(sanitizeAssistantPresentationText(text)).toEqual({ corrected: false, responseText: text })
  })
})

describe('calendar presentation values', () => {
  it('uses German labels without altering real URLs, addresses or requested code', () => {
    const text = '28.10.2026, 10:00–11:00 (Europe/Vienna), vorläufig/tentative. https://example.org/Europe/Vienna mail@example.org'
    const actual = sanitizeAssistantPresentationText(text).responseText
    expect(actual).toBe('28.10.2026, 10:00–11:00 (Wiener Zeit), vorläufig. https://example.org/Europe/Vienna mail@example.org')
    expect(sanitizeAssistantPresentationText('```text\nEurope/Vienna tentative\n```', { preserveCodeBlocks: true }).responseText)
      .toBe('```text\nEurope/Vienna tentative\n```')
  })
})


it('presents the reported internal knowledge terms without changing source URLs or asking permissions', () => {
  const original = 'In der Knowledge-Seite steht der Pending-Action-Eintrag. Quelle: https://example.test/Knowledge-Seite'
  expect(sanitizeAssistantPresentationText(original).responseText)
    .toBe('In der Wissensübersicht steht der Vermerk. Quelle: https://example.test/Knowledge-Seite')
})


describe('provider tool control tags in visible presentation', () => {
  test('removes reserved DSML tags even after a real tool result without changing answer content', () => {
    const before = '- **Ergebnis:** 21 Treffer.\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n'
    const after = 'Die Quelle bleibt: https://example.org/a?x=1&y=2.\n```ts\nconst total = 21\n```\n<em>Original</em>'
    for (const tag of ['</｜｜DSML｜｜ parameter>', '<｜DSML｜parameter name="content">', '</|DSML|parameter>']) {
      for (const hasExecutedToolResult of [false, true]) {
        const guarded = sanitizeAssistantOutput({ responseText: before + tag + after, hasExecutedToolResult })
        expect(sanitizeAssistantPresentationText(guarded.responseText, { preserveCodeBlocks: true }).responseText)
          .toBe(before + after)
      }
    }
    expect(sanitizeAssistantPresentationText('DSML ist hier nur ein Wort.').responseText).toBe('DSML ist hier nur ein Wort.')
  })
})
