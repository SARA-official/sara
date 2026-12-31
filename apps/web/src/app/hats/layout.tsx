import { AuthGuard } from '@/components/auth/AuthGuard'

export default function HatsLayout({ children }: { children: React.ReactNode }) {
  return <AuthGuard>{children}</AuthGuard>
}
