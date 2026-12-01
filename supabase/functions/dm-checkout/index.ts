import { createClient } from 'npm:@supabase/supabase-js@2'

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, apikey, authorization, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS' }
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } })
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PLANS = ['personale', 'personale_ia', 'business', 'team']
const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, '0')).join('')
const pick = (a: string, n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => a[x % a.length]).join('')

// x-www-form-urlencoded with Stripe's nested keys
function form(o: Record<string, unknown>, pre = '', out: string[] = []): string {
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null) continue
    const key = pre ? `${pre}[${k}]` : k
    if (typeof v === 'object') form(v as Record<string, unknown>, key, out)
    else out.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(v)))
  }
  return out.join('&')
}
export async function stripe(path: string, body?: Record<string, unknown>, method = body ? 'POST' : 'GET') {
  const r = await fetch('https://api.stripe.com/v1/' + path, { method, headers: { Authorization: 'Bearer ' + Deno.env.get('DM_STRIPE_SK'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: body ? form(body) : undefined })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j?.error?.message ?? 'stripe_' + r.status)
  return j
}

// Starts a Stripe Checkout (subscription) for a DayMarck plan.
// From the landing page (no login): creates the account locked until payment, like the previous flow.
// From the app (logged in): upgrade or change of plan; the 9,89 € lifetime customers get the "Fondatori" coupon.
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'method' }, 405)
  if (!Deno.env.get('DM_STRIPE_SK')) return json({ error: 'not_configured' }, 503)
  const b = await req.json().catch(() => null) as { email?: string; name?: string; ref?: string; lang?: string; hp?: string; market?: string; plan?: string; period?: string } | null
  if (!b) return json({ error: 'bad' }, 400)
  if (b.hp) return json({ ok: true })
  const plan = PLANS.includes(String(b.plan)) ? String(b.plan) : ''
  const period = b.period === 'y' ? 'y' : 'q'
  if (!plan) return json({ error: 'plan' }, 400)
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
  const { data: cfg } = await sb.from('app_config').select('key,value')
  const c: Record<string, string> = Object.fromEntries((cfg ?? []).map((r) => [r.key, r.value]))
  const prices = JSON.parse(c.dm_prices ?? '{}')
  const price = prices?.[plan]?.[period]
  if (!price) return json({ error: 'plan' }, 400)
  const landing = (c.landing_url ?? 'https://daymarck.tech/').replace(/\/?$/, '/')
  const appUrl = c.app_url ?? landing + 'app/'

  // logged-in user (upgrade from the app)?
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  let uid: string | null = null, email = '', name = '', market = 'IT', lifetime = false, fromApp = false
  if (jwt && jwt.split('.').length === 3) {
    const { data: u } = await sb.auth.getUser(jwt)
    if (u?.user) { uid = u.user.id; email = (u.user.email ?? '').toLowerCase(); fromApp = true }
  }
  if (!fromApp) {
    email = String(b.email ?? '').trim().toLowerCase()
    if (!EMAIL.test(email) || email.length > 254) return json({ error: 'invalid_email' }, 400)
    name = String(b.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 80)
    if (name.length < 2 || !/\p{L}/u.test(name)) return json({ error: 'name_required' }, 400)
    market = ['IT', 'EU', 'US'].includes(String(b.market)) ? String(b.market) : ''
    if (!market) return json({ error: 'market_required' }, 400)
    // anti-spam: 5 per hour per IP, 60 per hour in total
    const ip = (req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for') ?? 'unknown').split(',')[0].trim()
    const ipHash = await sha(ip + ':' + c.cron_secret)
    const hourAgo = new Date(Date.now() - 3600_000).toISOString()
    const { count } = await sb.from('access_requests').select('id', { count: 'exact', head: true }).eq('ip_hash', ipHash).gte('created_at', hourAgo)
    if ((count ?? 0) >= 5) return json({ error: 'too_many' }, 429)
    const { count: global } = await sb.from('access_requests').select('id', { count: 'exact', head: true }).gte('created_at', hourAgo)
    if ((global ?? 0) >= 60) return json({ error: 'too_many' }, 429)
    const ref = String(b.ref ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16)
    await sb.from('access_requests').insert({ email, name, ref_code: ref || null, lang: market === 'IT' ? 'it' : 'en', market, ip_hash: ipHash, status: 'checkout' }).then(() => null, () => null)
    const known = await sb.rpc('uid_by_email', { p: email })
    uid = known.data ?? null
    if (!uid) {
      await sb.from('allowed_emails').upsert({ email })
      const { data: cu, error: ce } = await sb.auth.admin.createUser({ email, password: pick('abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789', 20), email_confirm: true, user_metadata: { name } })
      await sb.from('allowed_emails').delete().eq('email', email)
      if (ce || !cu?.user) { console.error('createUser', ce?.message); return json({ error: 'server' }, 500) }
      uid = cu.user.id
      await sb.from('user_flags').upsert({ user_id: uid, referral_enabled: true, access: 'payment', pay_sent_at: new Date().toISOString(), market, plan: 'personale' })
      if (ref) {
        const { data: rc } = await sb.from('referral_codes').select('user_id').eq('code', ref).maybeSingle()
        if (rc && rc.user_id !== uid) await sb.from('referral_attributions').upsert({ referred_user_id: uid, referrer_id: rc.user_id, code: ref }, { onConflict: 'referred_user_id', ignoreDuplicates: true })
      }
    } else {
      // existing account: if it is already active, it must change plan from inside the app (so we know it is really them)
      const { data: f } = await sb.from('user_flags').select('access').eq('user_id', uid).maybeSingle()
      if (f && f.access === 'active') return json({ error: 'use_app' }, 409)
    }
  }
  const { data: fl } = await sb.from('user_flags').select('market,lifetime').eq('user_id', uid).maybeSingle()
  if (fromApp) market = fl?.market ?? 'IT'
  lifetime = !!fl?.lifetime
  const { data: cur } = await sb.from('dm_subs').select('customer,subscription,status').eq('user_id', uid).maybeSingle()
  if (cur?.subscription && ['active', 'trialing', 'past_due'].includes(cur.status ?? '')) return json({ error: 'has_sub' }, 409)

  const en = market !== 'IT'
  const params: Record<string, unknown> = {
    mode: 'subscription',
    line_items: { 0: { price, quantity: 1 } },
    currency: market === 'US' ? 'usd' : 'eur',
    client_reference_id: uid,
    metadata: { app: 'daymarck', uid, plan, period },
    subscription_data: { metadata: { app: 'daymarck', uid, plan, period }, description: 'DayMarck' },
    success_url: (fromApp ? appUrl + '?paid=1' : landing + '?paid=1'),
    cancel_url: (fromApp ? appUrl : landing + '#prezzi'),
    locale: en ? 'en' : 'it',
    billing_address_collection: 'required',
    tax_id_collection: { enabled: 'true' },
    custom_fields: { 0: { key: 'cf', label: { type: 'custom', custom: en ? 'Tax code (Italy only)' : 'Codice fiscale (per la fattura)' }, type: 'text', optional: 'true', text: { maximum_length: 16 } } },
    custom_text: { submit: { message: en
      ? 'By paying you ask DayMarck (digital service) to start immediately and accept the terms at daymarck.tech/app/termini.html. The subscription renews automatically; you can cancel it at any time from the app.'
      : 'Pagando chiedi l’inizio immediato del servizio digitale DayMarck e accetti le condizioni su daymarck.tech/app/termini.html, prendendo atto che a fornitura iniziata perdi il diritto di recesso (art. 59 lett. o Cod. Consumo). L’abbonamento si rinnova da solo: puoi disdirlo quando vuoi dall’app.' } },
  }
  if (cur?.customer) params.customer = cur.customer; else params.customer_email = email
  if (cur?.customer) params.customer_update = { address: 'auto', name: 'auto' }
  if (lifetime && plan !== 'personale' && prices.coupon_fondatori) params.discounts = { 0: { coupon: prices.coupon_fondatori } }
  else params.allow_promotion_codes = 'true'
  try {
    const s = await stripe('checkout/sessions', params)
    return json({ url: s.url })
  } catch (e) {
    console.error('checkout', e instanceof Error ? e.message : e)
    return json({ error: 'stripe', detail: e instanceof Error ? e.message : '' }, 502)
  }
})
