import { RouteNotFound } from '@/components/layout/RouteNotFound'

export default function NotFound() {
  return <RouteNotFound copy="notFound" icon="action.search" backHref="/today" />
}
