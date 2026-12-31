/**
 * What went wrong with a model on the operator's own server, and where the text went instead.
 * The wire protocol does not identify a hosted provider or its billing account.
 */
import type { FossProviderEndpointMode } from '../../services/FossLocalProviderPolicy'
import { classifyProviderFailure, providerFailureLabel } from './providerKeyIssue'

export type LocalModelProblem =
  | 'context' | 'tools' | 'images' | 'format' | 'refused' | 'not_found' | 'no_access'
  | 'busy' | 'server_error' | 'unreachable' | 'empty' | 'failed' | 'address_changed' | 'release_ended'

/** The workspace's fallback model, when the call went on to it after the local model had failed. */
export interface LocalModelFallback {
  model: string
  provider: string
  /** `local`: another released server. `custom`: the operator's own keyed endpoint, named by its host. */
  endpoint?: 'local' | 'custom' | null
  host?: string | null
  answered: boolean
  /** Whether the text reached it. Always `yes` when it answered; `maybe` when nothing proves either. */
  delivered: 'yes' | 'maybe' | 'no'
}

/** These pass by themselves. The bell waits for them as for any provider outage. */
const PASSING: ReadonlySet<LocalModelProblem> = new Set(['busy', 'server_error', 'unreachable', 'empty', 'failed'])
/** Explained in the conversation itself when it is the chat's own answer that failed. */
const TOLD_IN_CHAT: ReadonlySet<LocalModelProblem> = new Set(['context', 'tools', 'images', 'format', 'refused'])

/** The status decides. Only a plain refusal of the request leaves the reason to the server's own words. */
export function localModelProblem(error: unknown, httpStatus: number | null, message?: string | null): LocalModelProblem {
  if (httpStatus !== null && httpStatus >= 400) {
    if (httpStatus === 401 || httpStatus === 403) return 'no_access'
    if (httpStatus === 404) return 'not_found'
    if (httpStatus === 408) return 'unreachable'
    if (httpStatus === 413) return 'context'
    if (httpStatus === 429) return 'busy'
    if (httpStatus >= 500) return 'server_error'
    const said = message ?? ''
    if (/context_length_exceeded|maximum context|(exceeds?|longer than|larger than) (the )?(model'?s? )?(available |maximum )?context|prompt is too long/i.test(said)) return 'context'
    if (/does not support (tools?|tool calls?|tool use|function calling)|tools? (are|is) not supported|tool choice requires/i.test(said)) return 'tools'
    if (/does not support (images?|image input|vision)|images? (inputs? )?(are|is) not supported|not a (vision|multimodal) model|missing data required for image/i.test(said)) return 'images'
    if (/response_format|json_schema|json_object/i.test(said)) return 'format'
    return 'refused'
  }
  const codes = new Set<unknown>()
  for (let cause = error as any, depth = 0; cause && typeof cause === 'object' && depth < 8; cause = cause.cause, depth++) codes.add(cause.code)
  if (codes.has('PROVIDER_EGRESS_POLICY_REQUIRED') || codes.has('PROVIDER_EGRESS_POLICY_MISMATCH')) return 'release_ended'
  if (codes.has('PROVIDER_EGRESS_BLOCKED')) return 'address_changed'
  if (codes.has('PROVIDER_EMPTY_COMPLETION')) return 'empty'
  // Not asked again yet, because it has just answered 429.
  if (codes.has('route_bypassed_429_cooldown')) return 'busy'
  const reason = classifyProviderFailure(error, 'local model')?.reason
  return reason === 'connection' || reason === 'timeout' || reason === 'unavailable' ? 'unreachable' : 'failed'
}

export interface LocalModelIncident {
  mode?: FossProviderEndpointMode
  problem: LocalModelProblem
  model: string
  workload: string
  httpStatus?: number | null
  fallback?: LocalModelFallback | null
}

/** Whether the bell reports it, and if so whether at once. `null`: the conversation already says it. */
export function localModelNotice(incident: LocalModelIncident): { key: string | null } | null {
  const { problem, model, workload, fallback } = incident
  if (workload === 'canonical_agent.chat' && (fallback?.answered || TOLD_IN_CHAT.has(problem))) return null
  // Text that left the house is always worth a line of its own, and at once.
  if (!fallback && PASSING.has(problem)) return { key: null }
  return { key: ['LOCAL_MODEL', problem, model,
    ...(fallback ? [fallback.answered ? 'answered' : `failed_${fallback.delivered}`, fallback.provider, fallback.model] : []),
    ...(problem === 'release_ended' && !fallback ? [] : [workload])].join(':').toLowerCase() }
}

const WORK: Readonly<Record<string, [string, string]>> = {
  'canonical_agent.chat': ['Antwort im Chat', 'Answer in the chat'],
  'chat.memory_pass': ['Notizen aus dem Chat', 'Notes from the chat'],
  'chat.title': ['Titel eines Gesprächs', 'Title of a conversation'],
  'chat.utility': ['Kleine Chat-Hilfen', 'Small chat helpers'],
  'email.triage': ['Mails einordnen', 'Sorting mail'],
  'knowledge.generation': ['Wissen und Zusammenfassungen', 'Knowledge and summaries'],
  'semantic_memory.wiki_projection': ['Wissensseiten', 'Knowledge pages'],
  'notes.ai_action': ['KI-Aktion in einer Notiz', 'AI action in a note'],
  'document.page_read': ['Bilder und Scans lesen', 'Reading images and scans'],
  'mail.compose': ['Mails entwerfen', 'Drafting mail'],
  'review_center.prediction': ['Vorhersage einer Entscheidung', 'Prediction of a decision'],
}

/** The server's own message may quote private text and is never repeated. */
export function describeLocalModelIncident(incident: LocalModelIncident & { locale: 'de' | 'en' }): { title: string; body: string } {
  const at = incident.locale === 'de' ? 0 : 1
  const say = (de: string, en: string) => [de, en][at]!
  const model = incident.model.trim()
  const { problem, fallback, mode = 'local' } = incident
  if (problem === 'release_ended') return {
    title: mode === 'custom'
      ? say('Die Freigabe deines Modellservers gilt nicht mehr', 'The release of your model server no longer applies')
      : say('Die Freigabe des lokalen Modells gilt nicht mehr', 'The release of the local model no longer applies'),
    body: say(`SARA darf ${model} nicht mehr aufrufen: Die Freigabe ist abgelaufen, oder Adresse und Freigabe passen nicht mehr zusammen. Bis dahin ruhen alle Arbeiten mit diesem Modell. Verlängern auf dem Server: scripts/foss/start authorize-provider ${mode} ...`,
      `SARA may no longer call ${model}: the release has ended, or it no longer matches the address. Until then all work with this model rests. Extend it on the server: scripts/foss/start authorize-provider ${mode} ...`),
  }
  const work = WORK[incident.workload]?.[at] ?? say('Lokales Modell', 'Local model')
  const http = incident.httpStatus ? ` (HTTP ${incident.httpStatus})` : ''
  const cause: Record<Exclude<LocalModelProblem, 'release_ended'>, [string, string]> = {
    context: [say(`zu lang für ${model}`, `too long for ${model}`),
      say(`Der Text ist länger, als das lokale Modell ${model} auf einmal aufnehmen kann.`, `The text is longer than the local model ${model} can take in at once.`)],
    tools: [say(`${model} kann keine Werkzeuge aufrufen`, `${model} cannot call tools`),
      say(`Das lokale Modell ${model} kann keine Werkzeuge aufrufen, und dieser Schritt braucht das.`, `The local model ${model} cannot call tools, and this step needs that.`)],
    images: [say(`${model} kann keine Bilder lesen`, `${model} cannot read images`),
      say(`Das lokale Modell ${model} kann keine Bilder lesen.`, `The local model ${model} cannot read images.`)],
    format: [say(`${model} antwortet nicht im verlangten Format`, `${model} does not answer in the required format`),
      say(`Der Modellserver mit ${model} kann nicht im verlangten Format (JSON) antworten.`, `The model server with ${model} cannot answer in the required format (JSON).`)],
    refused: [say(`${model} hat abgelehnt`, `${model} refused`),
      say(`Der Modellserver mit ${model} hat die Anfrage abgelehnt${http}.`, `The model server with ${model} refused the request${http}.`)],
    not_found: [say(`${model} nicht gefunden`, `${model} not found`),
      say(`Der Modellserver kennt das Modell ${model} oder die Adresse nicht${http}.`, `The model server does not know the model ${model} or the address${http}.`)],
    no_access: [say('dein Modellserver verweigert den Zugriff', 'your model server refuses access'),
      mode === 'custom'
        ? say(`Der Modellserver mit ${model} hat den Zugriff verweigert${http}.`, `The model server with ${model} refused access${http}.`)
        : say(`Der Modellserver mit ${model} hat den Zugriff verweigert${http}. SARA schickt an einen lokalen Server keinen Schlüssel.`, `The model server with ${model} refused access${http}. SARA sends no key to a local server.`)],
    busy: [say('dein Modellserver ist überlastet', 'your model server is overloaded'),
      say(`Der Modellserver mit ${model} nimmt gerade keine weiteren Anfragen an${http}.`, `The model server with ${model} takes no more requests at the moment${http}.`)],
    server_error: [say('Fehler auf deinem Modellserver', 'error on your model server'),
      say(`Der Modellserver mit ${model} meldete einen Fehler${http}.`, `The model server with ${model} reported an error${http}.`)],
    unreachable: [say('dein Modellserver antwortet nicht', 'your model server does not answer'),
      say(`Der Modellserver mit ${model} hat nicht geantwortet. Bitte prüfe, ob er läuft.`, `The model server with ${model} did not answer. Please check that it is running.`)],
    empty: [say(`${model} antwortete ohne Inhalt`, `${model} answered without content`),
      say(`Der Modellserver mit ${model} hat ohne Inhalt geantwortet.`, `The model server with ${model} answered without content.`)],
    failed: [say(`Aufruf von ${model} fehlgeschlagen`, `calling ${model} failed`),
      say(`Der Aufruf des lokalen Modells ${model} ist fehlgeschlagen.`, `Calling the local model ${model} failed.`)],
    address_changed: [say('die Adresse deines Modellservers stimmt nicht mehr', 'the address of your model server no longer matches'),
      say(`Der Modellserver mit ${model} liegt an einer anderen Adresse als freigegeben, oder er leitet an eine andere weiter. SARA ist dem nicht gefolgt.`, `The model server with ${model} is at another address than the released one, or it redirects to another. SARA did not follow.`)],
  }
  const [short, sentence] = cause[problem]
  if (!fallback) return { title: `${work}: ${short}`,
    body: `${sentence} ${say('Der Schritt ist nicht erledigt, und kein anderer Anbieter hat den Text bekommen.', 'The step is not done, and no other provider got the text.')}${
      TOLD_IN_CHAT.has(problem) ? ` ${say('Ein anderes Modell wählst du unter Automationen.', 'You can choose another model under Automations.')}` : ''}` }

  const own = fallback.endpoint === 'local'
  const label = providerFailureLabel(fallback.provider)
  const to = own ? say('deinen eigenen Modellserver', 'your own model server')
    : fallback.endpoint === 'custom' && fallback.host ? fallback.host : label === 'AI' ? fallback.provider : label
  const set = say(`Als Ersatzmodell des Arbeitsbereichs ist ${fallback.model} eingestellt.`, `The workspace has set ${fallback.model} as its fallback model.`)
  const change = say('Das Ersatzmodell änderst du unter Einstellungen › KI.', 'You can change the fallback model under Settings › AI.')
  if (fallback.answered) return {
    title: `${work}: ${own ? say(`${fallback.model} übernahm`, `${fallback.model} took over`) : say(`der Text ging an ${to}`, `the text went to ${to}`)}`,
    body: `${sentence} ${set} ${say(`Der Text ging deshalb an ${to}, und dort kam die Antwort her.`, `So the text went to ${to}, and the answer came from there.`)} ${change}` }
  const notDone = say('Der Schritt ist nicht erledigt.', 'The step is not done.')
  if (fallback.delivered === 'yes') return {
    title: `${work}: ${own ? short : say(`der Text ging an ${to}, ohne Ergebnis`, `the text went to ${to}, without a result`)}`,
    body: `${sentence} ${set} ${say(`Der Text ging deshalb auch an ${to}, und auch dort gelang es nicht.`, `So the text also went to ${to}, and it failed there too.`)} ${notDone} ${change}` }
  return { title: `${work}: ${short}`,
    body: `${sentence} ${set} ${fallback.delivered === 'maybe'
      ? say(`SARA hat es deshalb auch bei ${to} versucht, ohne Ergebnis. Ob der Text dort ankam, ist nicht sicher.`, `So SARA also tried ${to}, without a result. Whether the text arrived there is not certain.`)
      : say(`SARA hat es deshalb auch bei ${to} versucht, kam dort aber nicht an. Der Text blieb hier.`, `So SARA also tried ${to} but did not get through. The text stayed here.`)} ${notDone} ${change}` }
}

/** For the notice that closes an outage or an ended release. */
export const LOCAL_MODEL_RECOVERED = {
  de: { title: 'Das lokale Modell antwortet wieder', body: 'Eine spätere Anfrage an deinen Modellserver war erfolgreich.' },
  en: { title: 'The local model answers again', body: 'A later request to your model server succeeded.' },
} as const
