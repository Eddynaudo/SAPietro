import { createClient } from 'npm:@supabase/supabase-js@2'

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' }
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/
const p2 = (n: number) => String(n).padStart(2, '0')
const DAY_LIMIT = 30
const FREE_MONTH = 3
const minus = (at: string, min: number) => {
  const d = new Date(at + ':00Z'); d.setUTCMinutes(d.getUTCMinutes() - min)
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`
}

// Voice dictation: the spoken text is sent to Anthropic to extract title, date, time and reminders (mode "task"),
// or stock movements (mode "stock", Business plans only).
// Quotas: when app_config.dm_quotas = 'on', plan "personale" gets FREE_MONTH phrases per month; the other plans DAY_LIMIT per day.
// Otherwise every active user gets DAY_LIMIT per day (the behaviour before the plans).
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ error: 'method' }, 405)
  const key = Deno.env.get('ANTHROPIC_API_KEY')
  if (!key) return json({ error: 'no_key' }, 503)

  const url = Deno.env.get('SUPABASE_URL')!
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  const sb = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
  const { data: u } = await sb.auth.getUser(jwt)
  const uid = u?.user?.id
  if (!uid) return json({ error: 'auth' }, 401)
  const email = (u?.user?.email ?? '').toLowerCase()
  const { data: fl } = await sb.from('user_flags').select('access,plan,lifetime').eq('user_id', uid).maybeSingle()
  if (fl && fl.access !== 'active') return json({ error: 'not_allowed' }, 403)
  const { data: cfg } = await sb.from('app_config').select('key,value').in('key', ['admin_email', 'dm_quotas'])
  const C: Record<string, string> = Object.fromEntries((cfg ?? []).map((r) => [r.key, r.value]))
  const admin = !!email && (C.admin_email ?? '').toLowerCase() === email
  // plan of the workspace: the team owner's plan when the user is in a team
  let plan = fl?.plan ?? 'personale'
  const { data: tm } = await sb.from('team_members').select('team_id, teams(owner)').eq('user_id', uid).maybeSingle()
  const owner = (tm as { teams?: { owner?: string } } | null)?.teams?.owner
  if (owner && owner !== uid) { const { data: of } = await sb.from('user_flags').select('plan').eq('user_id', owner).maybeSingle(); plan = of?.plan ?? plan }
  const business = admin || plan === 'business' || plan === 'team'
  // Personale: no AI dictation. Only the founding customers (old lifetime purchase) keep FREE_MONTH a month, as promised to them.
  const blocked = !admin && C.dm_quotas === 'on' && plan === 'personale' && !fl?.lifetime
  const monthly = !admin && C.dm_quotas === 'on' && plan === 'personale' && !!fl?.lifetime

  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date())
  let used = 0
  if (monthly) {
    const { data: us } = await sb.from('voice_usage').select('n').eq('user_id', uid).gte('day', day.slice(0, 8) + '01')
    used = (us ?? []).reduce((a, r) => a + (r.n ?? 0), 0)
  } else {
    const { data: us } = await sb.from('voice_usage').select('n').eq('user_id', uid).eq('day', day).maybeSingle()
    used = us?.n ?? 0
  }
  const LIMIT = monthly ? FREE_MONTH : DAY_LIMIT
  const period = monthly ? 'month' : 'day'

  let body: { text?: string; now?: string; lang?: string; check?: boolean; mode?: string; items?: unknown }
  try { body = await req.json() } catch { return json({ error: 'bad' }, 400) }
  if (blocked && body.mode !== 'stock') return body.check ? json({ left: 0, limit: 0, period: 'none', plan, business }) : json({ error: 'plan', plan }, 403)
  if (body.check) return json({ left: Math.max(0, LIMIT - used), limit: LIMIT, period, plan, business })
  if (used >= LIMIT) return json({ error: 'limit', left: 0, limit: LIMIT, period, plan }, 429)

  const text = String(body.text ?? '').trim().slice(0, 600)
  if (!text) return json({ error: 'bad' }, 400)
  const lang = body.lang === 'en' ? 'English' : 'Italian'
  const ask = async (sys: string) => {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 600, system: sys, messages: [{ role: 'user', content: text }] }),
    })
    if (!r.ok) { console.error('anthropic', r.status, (await r.text()).slice(0, 300)); throw new Error('ai_' + r.status) }
    const j = await r.json()
    const raw = String(j?.content?.find?.((c: { type?: string }) => c.type === 'text')?.text ?? '')
    return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1))
  }

  if (body.mode === 'stock') {
    if (!business) return json({ error: 'plan' }, 403)
    const names = (Array.isArray(body.items) ? body.items : []).map((x) => String(x).slice(0, 80)).slice(0, 200)
    const sys = `You record stock (inventory) movements for a small business. The user speaks ${lang}.
Existing items (use EXACTLY one of these names when the user means it, also for plurals, synonyms or small differences): ${JSON.stringify(names)}
Reply with ONLY a JSON object: {"moves":[{"name": string, "delta": number (positive = goods in, negative = goods out), "unit": string (e.g. "pz", "casse", "kg", "confezioni") or "", "reason": "carico"|"scarico"|"vendita"|"reso"|"rettifica"}]}
Arrived/received/bought/loaded = carico (positive). Sold = vendita (negative). Used/taken/out/broken = scarico (negative). Returned by a customer = reso (positive). If the user states the current total ("ne ho 12"), use reason "rettifica" with delta = the stated total and set "set": true.
For new items use a short clear name in the user's language with a capital first letter. Never invent movements. If there is no stock movement, reply {"moves":[]}.`
    let p: { moves?: unknown }
    try { p = await ask(sys) } catch (e) { return json({ error: e instanceof Error ? e.message : 'parse' }, 502) }
    await updUsage()
    const moves = (Array.isArray(p.moves) ? p.moves : []).slice(0, 20).map((m: Record<string, unknown>) => ({
      name: String(m.name ?? '').slice(0, 80), delta: Math.round(Number(m.delta) * 1000) / 1000, unit: String(m.unit ?? '').slice(0, 12),
      reason: ['carico', 'scarico', 'vendita', 'reso', 'rettifica'].includes(String(m.reason)) ? String(m.reason) : '', set: m.set === true,
    })).filter((m) => m.name && Number.isFinite(m.delta) && m.delta !== 0 && Math.abs(m.delta) <= 1000000)
    return json({ moves, left: Math.max(0, LIMIT - used - 1), limit: LIMIT, period })
  }

  const now = String(body.now ?? '')
  if (!AT.test(now)) return json({ error: 'bad' }, 400)
  const dow = ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'][new Date(now.slice(0, 10) + 'T12:00:00Z').getUTCDay()]
  const sys = `You turn a spoken request into ONE task for a reminder app. The user speaks ${lang}. Current local date and time: ${now} (${dow}).
Reply with ONLY a JSON object, no other text:
{"title": string (short, no date/time words, no reminder phrases, max 100 chars), "note": string (extra details or ""), "due": "YYYY-MM-DDTHH:MM" or null (when the activity happens), "remind_before_min": array of up to 5 integers (minutes BEFORE the activity at which to alert the user), "remind_at": array of up to 5 strings "YYYY-MM-DDTHH:MM" (alerts at an explicit moment, used when the user gives a clock time/day for the alert)}

REMINDERS (important): the app alerts at the activity time automatically. Any phrase that asks to be alerted/reminded EARLIER is a reminder, NOT part of the title. The user may ask for several reminders in one sentence: return one entry for each. Examples (Italian and English): "ricordamelo un'ora prima" -> remind_before_min [60]; "avvisami 30 minuti prima" -> [30]; "ricordamelo il giorno prima" -> [1440]; "un giorno e un'ora prima" -> [1500]; "ricordamelo il giorno prima alle 18" -> remind_at [day before 18:00]; "avvisami mezz'ora prima e un giorno prima" -> [30,1440]; "ricordamelo il giorno prima e un'ora prima" -> [1440,60]; "remind me an hour before" -> [60]; "alert me the day before" -> [1440]. "Ricordami di X" / "remind me to X" only introduces the task X (strip it from the title) and is NOT a reminder by itself. If a reminder is requested without a quantity ("ricordamelo prima"), use [30]. Reminders only when asked; never invent them.

DATES: resolve relative dates (domani, dopodomani, venerdì, tra due ore, next Monday) from the current date; a weekday means its next occurrence after today; if a date is given without a time use 09:00; if only a time is given use today if still in the future, otherwise tomorrow; "pomeriggio/sera" with hours up to 12 means PM. Never invent info. Keep the user's language in title and note.`
  let p: { title?: unknown; note?: unknown; due?: unknown; remind_before_min?: unknown; remind_at?: unknown }
  try { p = await ask(sys) } catch (e) { return json({ error: e instanceof Error ? e.message : 'parse' }, 502) }
  await updUsage()
  const due = typeof p.due === 'string' && AT.test(p.due) ? p.due : null
  const set = new Set<string>()
  if (due) for (const m of Array.isArray(p.remind_before_min) ? p.remind_before_min : []) { const n = Math.round(Number(m)); if (n > 0 && n <= 60 * 24 * 60) set.add(minus(due, n)) }
  for (const x of Array.isArray(p.remind_at) ? p.remind_at : []) if (typeof x === 'string' && AT.test(x)) set.add(x)
  const reminders = [...set].filter((x) => x > now && (!due || x < due)).sort().slice(0, 5)
  const asked = (Array.isArray(p.remind_before_min) ? p.remind_before_min.length : 0) + (Array.isArray(p.remind_at) ? p.remind_at.length : 0)
  return json({ title: String(p.title ?? '').slice(0, 120), note: String(p.note ?? '').slice(0, 500), due, reminders, reminders_dropped: Math.max(0, asked - reminders.length), left: Math.max(0, LIMIT - used - 1), limit: LIMIT, period })

  async function updUsage() {
    const { data: cur } = await sb.from('voice_usage').select('n').eq('user_id', uid).eq('day', day).maybeSingle()
    await sb.from('voice_usage').upsert({ user_id: uid, day, n: (cur?.n ?? 0) + 1 })
  }
})
