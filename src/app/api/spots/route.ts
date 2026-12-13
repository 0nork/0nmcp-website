import { NextResponse } from 'next/server'
import { createSupabaseAdmin } from '@/lib/supabase/admin'

export async function GET() {
  try {
    // profiles are not readable through the public API; count server-side
    const supabase = createSupabaseAdmin()
    if (!supabase) return NextResponse.json({ count: 0, total: 100 })
    const { count } = await supabase
      .from('profiles')
      .select('id', { count: 'exact', head: true })

    return NextResponse.json({ count: count || 0, total: 100 })
  } catch {
    return NextResponse.json({ count: 0, total: 100 })
  }
}
