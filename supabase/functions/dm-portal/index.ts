import { createClient } from 'npm:@supabase/supabase-js@2'

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, apikey, authorization, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS' }
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

// Opens the Stripe customer portal (change card, download receipts, cancel) for the signed-in user's DayMarck subscription.
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  const { data: u } = await sb.auth.getUser(jwt)
  if (!u?.user) return json({ error: 'auth' }, 401)
  const { data: s } = await sb.from('dm_subs').select('customer').eq('user_id', u.user.id).maybeSingle()
  if (!s?.customer) return json({ error: 'no_sub' }, 404)
  const { data: cfg } = await sb.from('app_config').select('value').eq('key', 'app_url').maybeSingle()
  const r = await fetch('https://api.stripe.com/v1/billing_portal/sessions', { method: 'POST', headers: { Authorization: 'Bearer ' + Deno.env.get('DM_STRIPE_SK'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'customer=' + encodeURIComponent(s.customer) + '&return_url=' + encodeURIComponent(cfg?.value ?? 'https://daymarck.tech/app/') })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) { console.error('portal', j?.error?.message); return json({ error: 'stripe', detail: j?.error?.message ?? '' }, 502) }
  return json({ url: j.url })
})
