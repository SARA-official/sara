import { RouteNotFound } from '@/components/layout/RouteNotFound'

export default function NotFound() {
  return <RouteNotFound copy="companyNotFound" icon="entity.company" backHref="/companies" />
}
