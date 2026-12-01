import { createClient } from 'npm:@supabase/supabase-js@2'

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' }
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')

// The owner of a Business Team account adds a collaborator by email.
// New email: an account is created and the collaborator receives a personal code to choose the password (same flow as after payment).
// Existing DayMarck account (not in another team): it is added to the team and notified.
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ error: 'method' }, 405)
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  const { data: u } = await sb.auth.getUser(jwt)
  const me = u?.user
  if (!me) return json({ error: 'auth' }, 401)
  const b = await req.json().catch(() => null) as { email?: string; name?: string; lang?: string } | null
  const email = String(b?.email ?? '').trim().toLowerCase()
  const name = String(b?.name ?? '').trim().slice(0, 60)
  if (!EMAIL.test(email) || email.length > 254) return json({ error: 'email' }, 400)
  if (email === (me.email ?? '').toLowerCase()) return json({ error: 'self' }, 400)

  const { data: cfg } = await sb.from('app_config').select('key,value')
  const c: Record<string, string> = Object.fromEntries((cfg ?? []).map((r) => [r.key, r.value]))
  const admin = (c.admin_email ?? '').toLowerCase() === (me.email ?? '').toLowerCase()
  const { data: fl } = await sb.from('user_flags').select('plan').eq('user_id', me.id).maybeSingle()
  if (!admin && fl?.plan !== 'team') return json({ error: 'plan' }, 403)
  const { data: team } = await sb.from('teams').select('id,name').eq('owner', me.id).maybeSingle()
  if (!team) return json({ error: 'no_team' }, 400)
  const { count } = await sb.from('team_members').select('user_id', { count: 'exact', head: true }).eq('team_id', team.id)
  const max = Number(c.team_max ?? '10') || 10
  if ((count ?? 0) >= max + 1) return json({ error: 'max', max }, 400)

  let { data: uid } = await sb.rpc('uid_by_email', { p: email })
  const isNew = !uid
  let code = ''
  if (isNew) {
    const pw = crypto.randomUUID() + crypto.randomUUID()
    const { data: cu, error: ce } = await sb.auth.admin.createUser({ email, password: pw, email_confirm: true })
    if (ce || !cu?.user) { console.error('createUser', ce?.message); return json({ error: 'create' }, 500) }
    uid = cu.user.id
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    code = [...crypto.getRandomValues(new Uint8Array(8))].map((x) => A[x % A.length]).join('')
    const h = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${code}:${uid}`)))
    await sb.from('access_codes').upsert({ user_id: uid, code_hash: h, attempts: 0, created_at: new Date().toISOString() })
    await sb.from('user_flags').upsert({ user_id: uid, access: 'code', referral_enabled: false, plan: 'personale' })
  } else {
    const { data: other } = await sb.from('team_members').select('team_id').eq('user_id', uid).maybeSingle()
    if (other && other.team_id !== team.id) return json({ error: 'other_team' }, 409)
    if (other) return json({ ok: true, already: true })
  }
  const { error: me2 } = await sb.from('team_members').insert({ team_id: team.id, user_id: uid, role: 'member', name: name || null, email })
  if (me2) { console.error('member insert', me2.message); return json({ error: 'db' }, 500) }

  const en = b?.lang === 'en'
  const tn = team.name || 'Team'
  const link = `${c.app_url ?? 'https://daymarck.tech/app/'}?activate=${encodeURIComponent(email)}`
  const text = isNew
    ? (en
      ? `Hi${name ? ' ' + name : ''},\n\n${me.email} added you to the team "${tn}" on DayMarck, the smart agenda.\n\nYOUR PERSONAL CODE:  ${code}\n\nTap this link, enter the code and choose your password:\n${link}\n\nThe code is personal: do not share it.\n\n— DayMarck · Myvikon S.r.l.`
      : `Ciao${name ? ' ' + name : ''},\n\n${me.email} ti ha aggiunto al team "${tn}" su DayMarck, l’agenda smart.\n\nIL TUO CODICE PERSONALE:  ${code}\n\nTocca questo link, inserisci il codice e scegli la tua password:\n${link}\n\nIl codice è personale: non condividerlo.\n\n— DayMarck · Myvikon S.r.l.`)
    : (en
      ? `Hi,\n\n${me.email} added you to the team "${tn}" on DayMarck. Open the app to see the shared agenda and stock:\n${c.app_url ?? 'https://daymarck.tech/app/'}\n\n— DayMarck · Myvikon S.r.l.`
      : `Ciao,\n\n${me.email} ti ha aggiunto al team "${tn}" su DayMarck. Apri l’app per vedere l’agenda e il magazzino condivisi:\n${c.app_url ?? 'https://daymarck.tech/app/'}\n\n— DayMarck · Myvikon S.r.l.`)
  let sent = false
  if (c.resend_api_key && c.mail_from) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST', headers: { Authorization: 'Bearer ' + c.resend_api_key, 'Content-Type': 'application/json', 'Idempotency-Key': `team-${team.id}-${uid}` },
        body: JSON.stringify({ from: c.mail_from, to: [email], subject: en ? `DayMarck: you joined the team "${tn}"` : `DayMarck: sei nel team "${tn}"`, text }),
      })
      sent = r.ok
      if (r.ok) await sb.from('mail_log').insert({ kind: 'team-invite' })
    } catch (_e) { /* reported below */ }
  }
  return json({ ok: true, new: isNew, sent })
})
