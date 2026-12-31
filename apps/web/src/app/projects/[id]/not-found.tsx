import { RouteNotFound } from '@/components/layout/RouteNotFound'

export default function NotFound() {
  return <RouteNotFound copy="projectNotFound" icon="entity.project" backHref="/projects" />
}
