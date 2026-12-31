import {OutboundDraftContentSchema,humanizeInfoText,normalizeBrowserLocale,FORMAT_LOCALE_BY_UI_LOCALE,DEFAULT_UI_LOCALE} from '@sara/contracts'

/** Only machine slots are rendered; stored user/model prose is retained in its original language. */
export function todayInfoDisplayText(text: string, locale: string | undefined, timeZone: string): string {
  const lang=normalizeBrowserLocale(locale) ?? DEFAULT_UI_LOCALE
  const labels=lang==='de'
    ? {reason:'Grund',fallback:'Der Grund wird in den Details festgehalten',sender:(domain:string)=>`Absender bei ${domain}`,
      reasons:{worker_failed:'Der Hintergrunddienst ist ausgefallen',wake_start_unconfirmed:'Der Hintergrunddienst hat nicht rechtzeitig gestartet'}}
    : {reason:'Reason',fallback:'The reason is recorded in the details',sender:(domain:string)=>`Sender at ${domain}`,
      reasons:{worker_failed:'The background service stopped',wake_start_unconfirmed:'The background service did not start in time'}}
  return todayDateDisplayText(humanizeInfoText(text,{
    formatTime:(iso)=>todayDateDisplayText(iso,locale,timeZone),
    reasonLabel:labels.reason,reason:(code)=>(labels.reasons as Record<string,string>)[code]??null,
    fallbackReason:labels.fallback,addressWithoutName:labels.sender,
  }),locale,timeZone)
}

// Links/identities are never rewritten. This is display projection, not prose editing.
const DATE_OR_LINK = /(?:https?:\/\/|(?<!\w)\/[a-zA-Z])[^\s<>]+|(?<![\w/])\d{4}-\d{2}-\d{2}(?:[T ](?:\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?|\d{2}-\d{2}-\d{2}(?:-\d{3,6})?|\d{6}(?:\.\d+)?)(?:Z|[+-]\d{2}(?::?\d{2})?)?)?(?![\w/])/g
const POSTGRES_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[+-]\d{2}(?::?\d{2})?)?$/
const DISPLAY_FIELDS = new Set(['title','subtitle','summary','text','display_text','line','sentence','label','name',
  'source','source_label','meta','meta_text','detail','details','notes','paragraphs','lines','description','prepared',
  'statement','explanation','waiting_label','time_label','time','dateLabel','date','overlapLabel','limitations','choices','tomorrow'])

/** Preserve fractional precision and offset; only normalize SQL serialization for existing Web formatters. */
export function normalizeTodayTimestamp(value: string): string {
  if (!POSTGRES_TIME.test(value)) return value
  const iso=value.replace(' ','T').replace(/([+-]\d{2})$/,'$1:00').replace(/([+-]\d{2})(\d{2})$/,'$1:$2')
  return Number.isFinite(Date.parse(iso))?iso:value
}

/** Calendar dates stay civil dates; moments use the user's zone, including DST and day rollover. */
export function todayDateDisplayText(text:string,locale:string|undefined,timeZone:string):string {
  const lang=normalizeBrowserLocale(locale)??DEFAULT_UI_LOCALE
  return text.replace(DATE_OR_LINK,token=>{
    if(token.startsWith('http')||token.startsWith('/'))return token
    const dateOnly=/^\d{4}-\d{2}-\d{2}$/.test(token)
    const civil=new Date(`${token.slice(0,10)}T12:00:00Z`)
    if(!Number.isFinite(civil.getTime())||civil.toISOString().slice(0,10)!==token.slice(0,10))return token
    let iso=dateOnly?token:token.replace(' ','T').replace(/([+-]\d{2})$/,'$1:00').replace(/([+-]\d{2})(\d{2})$/,'$1:$2')
    iso=iso.replace(/T(\d{2})-(\d{2})-(\d{2})(?:-(\d+))?Z$/,
      (_match,hour,minute,second,fraction)=>`T${hour}:${minute}:${second}${fraction?'.'+fraction:''}Z`)
      .replace(/T(\d{2})(\d{2})(\d{2})(\.\d+)?Z$/,(_match,hour,minute,second,fraction)=>`T${hour}:${minute}:${second}${fraction??''}Z`)
    if(!dateOnly&&!/(?:Z|[+-]\d{2}:\d{2})$/.test(iso))iso+='Z'
    const date=new Date(dateOnly?`${iso}T12:00:00Z`:iso)
    if(!Number.isFinite(date.getTime()))return token
    return new Intl.DateTimeFormat(FORMAT_LOCALE_BY_UI_LOCALE[lang],{
      year:'numeric',month:'short',day:'numeric',...(dateOnly?{}:{hour:'2-digit',minute:'2-digit',hourCycle:'h23'}),
      timeZone:dateOnly?'UTC':timeZone,
    }).format(date)
  })
}

/** Same producer projection for newly built pages and older saved pages. Raw instants remain structured. */
export function projectTodayDisplayDates<T>(value:T,locale:string|undefined,timeZone:string):T {
  const walk=(current:unknown,key='',path=''):unknown=>{
    if(typeof current==='string'){
      if(DISPLAY_FIELDS.has(key)||(key==='day'&&path.includes('.conflicts')))
        return todayDateDisplayText(current,locale,timeZone)
      // These legacy instant slots are consumed by existing Web date formatters, not prose.
      if(key.endsWith('_at')||['at','since','when','stamp'].includes(key))return normalizeTodayTimestamp(current)
      return current
    }
    if(Array.isArray(current))return current.map(item=>walk(item,key,path+'[]'))
    if(current&&typeof current==='object')return Object.fromEntries(Object.entries(current).map(([name,item])=>
      [name,(name==='resume_write'||name==='decision_question')?item:walk(item,name,path+'.'+name)]))
    return current
  }
  return walk(value)as T
}

/** Draft only. Use only the shared meeting name, never a calendar label or slot details. */
export function todayOrganizerClarification(locale: string | undefined, targetTitle: string, comparisonTitle: string) {
  const name = (title: string) => title.replace(/\s*\([^()]*\)\s*$/u, '').trim()
  const shared = name(targetTitle)
  const identifiable = shared && shared === name(comparisonTitle) && !/[\p{Cc}\p{Cf}@]|https?:|\d[.:/-]\d/iu.test(shared)
  const subject = (prefix: string) => identifiable && OutboundDraftContentSchema.shape.subject.safeParse(prefix + ': ' + shared).success
    ? prefix + ': ' + shared : prefix
  const language = normalizeBrowserLocale(locale) ?? DEFAULT_UI_LOCALE
  return language === 'de' ? {
    subject: subject('Rückfrage zum wiederkehrenden Termin'),
    after: 'Guten Tag,\n\nich sehe zwei Terminserien. Welcher Termin gilt aktuell? Soll eine der beiden Serien beendet werden? Falls ja, welche und wer übernimmt das?\n\nVielen Dank!',
    reason: 'Entwurf zur Klärung der beiden Terminserien. Es wird keine Nachricht gesendet.',
  } : {
    subject: subject('Question about our recurring meeting'),
    after: 'Hello,\n\nI see two recurring meeting series. Which time slot is current? Should either series end? If so, which one and who should take care of it?\n\nThank you!',
    reason: 'Draft to clarify the two recurring meetings. No email will be sent.',
  }
}
