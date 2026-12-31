import { AuthGuard } from '@/components/auth/AuthGuard'

export default function AIEmployeesLayout({ children }: { children: React.ReactNode }) {
  return <AuthGuard>{children}</AuthGuard>
}
