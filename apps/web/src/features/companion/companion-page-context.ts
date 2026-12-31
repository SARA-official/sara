export type CompanionPageObjectType =
  | 'contact'
  | 'company'
  | 'project'
  | 'task'
  | 'email_message'
  | 'calendar_event'

export interface CompanionPageContext {
  path: string
  area_label: string
  page_title: string
  object?: { type: CompanionPageObjectType; id: string }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function object(type: CompanionPageObjectType, id: string | null | undefined) {
  return id && UUID.test(id) ? { type, id } : undefined
}

/** Builds server context from the current URL without guessing from page text. */
export function buildCompanionPageContext(
  pathname: string,
  searchParams: Pick<URLSearchParams, 'get'>,
  areaLabel: string,
  pageTitle: string,
): CompanionPageContext {
  const path = pathname.startsWith('/') ? pathname : `/${pathname}`
  const segments = path.split('/').filter(Boolean)
  const [section, id] = segments
  let pageObject: CompanionPageContext['object']

  if (segments.length === 2 && id !== 'new') {
    if (section === 'contacts') pageObject = object('contact', id)
    else if (section === 'companies') pageObject = object('company', id)
    else if (section === 'projects') pageObject = object('project', id)
    else if (section === 'tasks') pageObject = object('task', id)
  } else if (path === '/tasks') {
    pageObject = object('task', searchParams.get('task'))
  } else if (path === '/emails') {
    pageObject = object('email_message', searchParams.get('message'))
  } else if (path === '/calendar') {
    pageObject = object('calendar_event', searchParams.get('event'))
  }

  return {
    path,
    area_label: areaLabel,
    page_title: pageTitle,
    ...(pageObject ? { object: pageObject } : {}),
  }
}
