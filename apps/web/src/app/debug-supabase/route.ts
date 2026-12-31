import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function GET() {
  const stats = {
    timestamp: new Date().toISOString(),
    message: 'Debug endpoint for Supabase client monitoring',
    note: 'Check browser console for detailed logs',
  };

  return NextResponse.json(stats);
}
