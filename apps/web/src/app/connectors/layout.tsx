import { AuthGuard } from '@/components/auth/AuthGuard'

export default function ConnectorsLayout({ children }: { children: React.ReactNode }) {
  return <AuthGuard>{children}</AuthGuard>
}
