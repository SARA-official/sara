import { AuthGuard } from '@/components/auth/AuthGuard'

export default function GovernanceLayout({ children }: { children: React.ReactNode }) {
  return <AuthGuard>{children}</AuthGuard>
}
