import { RouteNotFound } from '@/components/layout/RouteNotFound'

export default function NotFound() {
  return <RouteNotFound copy="employeeNotFound" icon="entity.employee" backHref="/employees" />
}
