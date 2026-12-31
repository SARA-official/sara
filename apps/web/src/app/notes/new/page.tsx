import { redirect } from 'next/navigation'

export default function NotesLegacyNewRoute() {
  redirect('/notes?create=1')
}
