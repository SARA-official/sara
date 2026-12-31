import { AuthGuard } from '@/components/auth/AuthGuard'

export default function OperationsLayout({ children }: { children: React.ReactNode }) {
  return <AuthGuard>{children}</AuthGuard>
}
