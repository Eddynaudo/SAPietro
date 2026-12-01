import { createClient } from 'npm:@supabase/supabase-js@2'

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')
const EU = ['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK']
const PLAN_NAME: Record<string, string> = { personale: 'Personale', personale_ia: 'Personale + IA', business: 'Business', team: 'Business Team' }

function form(o: Record<string, unknown>, pre = '', out: string[] = []): string {
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null) continue
    const key = pre ? `${pre}[${k}]` : k
    if (typeof v === 'object') form(v as Record<string, unknown>, key, out)
    else out.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(v)))
  }
  return out.join('&')
}
async function stripe(path: string, body?: Record<string, unknown>) {
  const r = await fetch('https://api.stripe.com/v1/' + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + Deno.env.get('DM_STRIPE_SK'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: body ? form(body) : undefined })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j?.error?.message ?? 'stripe_' + r.status)
  return j
}
const FIC = 'https://api-v2.fattureincloud.it'
async function fic(path: string, body?: unknown) {
  const r = await fetch(FIC + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + Deno.env.get('FIC_TOKEN'), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error('fic_' + r.status + ': ' + JSON.stringify(j?.error ?? j).slice(0, 300))
  return j
}

// Stripe events of the Myvikon account for the DayMarck subscriptions.
// Events are not trusted as sent: every object is fetched again from Stripe with our key before it is used.
Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method' }, 405)
  const ev = await req.json().catch(() => null) as { id?: string; type?: string; data?: { object?: { id?: string } } } | null
  if (!ev?.id || !ev.type || !ev.data?.object?.id) return json({ error: 'bad' }, 400)
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
  const { data: cfg } = await sb.from('app_config').select('key,value')
  const c: Record<string, string> = Object.fromEntries((cfg ?? []).map((r) => [r.key, r.value]))
  const alert = (title: string, body: string) => fetch(Deno.env.get('SUPABASE_URL') + '/functions/v1/admin-alert', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-secret': c.cron_secret }, body: JSON.stringify({ title, body, target: 'users' }) }).catch(() => null)
  const mail = async (to: string, subject: string, text: string, idem: string) => {
    if (!c.resend_api_key || !c.mail_from) return false
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + c.resend_api_key, 'Content-Type': 'application/json', 'Idempotency-Key': idem }, body: JSON.stringify({ from: c.mail_from, to: [to], subject, text }) }).catch(() => null)
    if (r?.ok) await sb.from('mail_log').insert({ kind: 'dm-sub' })
    return !!r?.ok
  }
  const id = ev.data.object.id
  const { error: dup } = await sb.from('stripe_events').insert({ event_id: 'dm:' + ev.id, type: ev.type })
  if (dup) return json({ ok: true, duplicate: true })
  const undo = async () => { await sb.from('stripe_events').delete().eq('event_id', 'dm:' + ev.id) }

  try {
    // ----- subscription status (new, changed, cancelled) -----
    const syncSub = async (subId: string) => {
      const s = await stripe('subscriptions/' + subId)
      if (s?.metadata?.app !== 'daymarck') return null
      const uid = s.metadata.uid as string
      const item = s.items?.data?.[0]
      const plan = item?.price?.metadata?.plan ?? s.metadata.plan
      const period = item?.price?.metadata?.period ?? s.metadata.period
      const end = item?.current_period_end ?? s.current_period_end
      await sb.from('dm_subs').upsert({ user_id: uid, customer: s.customer, subscription: s.id, plan, period, status: s.status, currency: s.currency, current_period_end: end ? new Date(end * 1000).toISOString() : null, cancel_at_period_end: !!s.cancel_at_period_end, updated_at: new Date().toISOString() })
      const { data: fl } = await sb.from('user_flags').select('access,lifetime').eq('user_id', uid).maybeSingle()
      if (['active', 'trialing', 'past_due'].includes(s.status)) {
        await sb.from('user_flags').update({ plan, plan_until: end ? new Date(end * 1000).toISOString() : null }).eq('user_id', uid)
      } else if (['canceled', 'unpaid', 'incomplete_expired'].includes(s.status)) {
        // subscription over: lifetime customers go back to Personale, the others lose access until they subscribe again
        const upd: Record<string, unknown> = { plan: 'personale', plan_until: null }
        if (!fl?.lifetime && fl?.access === 'active') upd.access = 'payment'
        await sb.from('user_flags').update(upd).eq('user_id', uid)
      }
      return { s, uid, plan, period }
    }

    if (ev.type === 'checkout.session.completed') {
      const ss = await stripe('checkout/sessions/' + id)
      if (ss?.metadata?.app !== 'daymarck' || ss.mode !== 'subscription' || !ss.subscription) return json({ ok: true, ignored: true })
      if (ss.payment_status !== 'paid' && ss.payment_status !== 'no_payment_required') return json({ ok: true, waiting: true })
      const r = await syncSub(ss.subscription)
      if (!r) return json({ ok: true })
      const { uid, plan, period } = r
      const cf = (ss.custom_fields ?? []).find((f: { key: string }) => f.key === 'cf')?.text?.value ?? null
      if (cf) await sb.from('user_flags').update({ tax_code: String(cf).toUpperCase().replace(/\s/g, '').slice(0, 16) }).eq('user_id', uid)
      // referral: the first payment of each subscription counts as one purchase
      await sb.from('purchases').insert({ user_id: uid, provider: 'stripe', external_id: ss.subscription, amount_cents: ss.amount_total ?? 0, currency: String(ss.currency ?? 'eur').toUpperCase(), status: 'confirmed' }).then(() => null, () => null)
      const { data: u } = await sb.auth.admin.getUserById(uid)
      const to = u?.user?.email ?? ss.customer_details?.email
      const { data: fl } = await sb.from('user_flags').select('access,market').eq('user_id', uid).maybeSingle()
      const en = fl?.market && fl.market !== 'IT'
      const amt = ((ss.amount_total ?? 0) / 100).toFixed(2)
      const amount = ss.currency === 'usd' ? `$${amt}` : `${amt.replace('.', ',')} €`
      const pn = PLAN_NAME[plan] ?? plan
      const per = period === 'y' ? (en ? 'yearly' : 'annuale') : (en ? 'quarterly' : 'trimestrale')
      if (fl?.access === 'payment' && to) {
        const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
        const code = [...crypto.getRandomValues(new Uint8Array(8))].map((x) => A[x % A.length]).join('')
        const h = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${code}:${uid}`)))
        await sb.from('access_codes').upsert({ user_id: uid, code_hash: h, attempts: 0, created_at: new Date().toISOString() })
        await sb.from('user_flags').update({ access: 'code', referral_enabled: true }).eq('user_id', uid)
        const link = `${c.app_url ?? 'https://daymarck.tech/app/'}?activate=${encodeURIComponent(to)}`
        const terms = 'https://daymarck.tech/app/termini.html'
        const text = en
          ? `Hi,\n\nwe received your payment for DayMarck ${pn} (${per} subscription, ${amount}) — thank you!\n\nYOUR CONFIRMATION CODE:  ${code}\n\nTo activate the app tap this link, enter the code and choose your password:\n${link}\n\nThe code is personal: do not share it. The subscription renews automatically; you can cancel it at any time from the app (User area › Subscription). The invoice will follow by email.\nTerms: ${terms}\n\n— DayMarck · Myvikon S.r.l.`
          : `Ciao,\n\nabbiamo ricevuto il pagamento di DayMarck ${pn} (abbonamento ${per}, ${amount}) — grazie!\n\nIL TUO CODICE DI CONFERMA:  ${code}\n\nPer attivare l’app tocca questo link, inserisci il codice e scegli la tua password:\n${link}\n\nIl codice è personale: non condividerlo. L’abbonamento si rinnova da solo e puoi disdirlo quando vuoi dall’app (Area utente › Abbonamento). La fattura ti arriva per email.\nCondizioni: ${terms}\n\n— DayMarck · Myvikon S.r.l.`
        const ok = await mail(to, en ? 'DayMarck: payment received, here is your code' : 'DayMarck: pagamento ricevuto, ecco il tuo codice', text, 'dm-code-' + ss.id)
        await alert('💶 Nuovo abbonamento DayMarck', `${to}: ${pn} ${per}, ${amount}. ${ok ? 'Codice di attivazione inviato.' : '⚠️ Email col codice NON inviata: usa "Invia codice" in Utenti.'}`)
      } else {
        await alert('💶 Abbonamento DayMarck', `${to}: ${pn} ${per}, ${amount} (account già attivo, piano aggiornato).`)
      }
      return json({ ok: true })
    }

    if (ev.type === 'customer.subscription.updated' || ev.type === 'customer.subscription.deleted' || ev.type === 'customer.subscription.created') {
      const r = await syncSub(id)
      if (r && ev.type === 'customer.subscription.deleted') await alert('DayMarck: abbonamento terminato', `Utente ${r.uid}: abbonamento ${PLAN_NAME[r.plan] ?? r.plan} chiuso.`)
      return json({ ok: true })
    }

    if (ev.type === 'invoice.paid') {
      const inv = await stripe('invoices/' + id)
      const subId = inv.subscription ?? inv.parent?.subscription_details?.subscription
      if (!subId) return json({ ok: true, ignored: true })
      const r = await syncSub(subId)
      if (!r) return json({ ok: true, ignored: true })
      if (!inv.amount_paid) return json({ ok: true, zero: true })
      const { data: done } = await sb.from('dm_invoices').select('fic_id').eq('stripe_invoice', inv.id).maybeSingle()
      if (done?.fic_id) return json({ ok: true, invoiced: true })
      await sb.from('dm_invoices').upsert({ stripe_invoice: inv.id, user_id: r.uid, status: 'pending', amount_cents: inv.amount_paid, currency: inv.currency })
      try {
        const res = await ficInvoice(inv, r.uid, r.plan, r.period)
        await sb.from('dm_invoices').update({ fic_id: res.id, fic_number: res.number, status: res.sent ? 'sent' : 'created', error: res.warn ?? null }).eq('stripe_invoice', inv.id)
        if (res.warn) await alert('🧾 Fattura DayMarck da controllare', `Fattura n. ${res.number} creata su Fatture in Cloud per ${inv.customer_email}: ${res.warn}`)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        await sb.from('dm_invoices').update({ status: 'error', error: msg.slice(0, 500) }).eq('stripe_invoice', inv.id)
        await alert('⚠️ Fattura DayMarck NON creata', `Pagamento ${inv.id} di ${inv.customer_email} (${(inv.amount_paid / 100).toFixed(2)} ${String(inv.currency).toUpperCase()}): ${msg.slice(0, 300)}. Creala a mano su Fatture in Cloud.`)
      }
      return json({ ok: true })
    }
    if (ev.type === 'invoice.payment_failed') {
      const inv = await stripe('invoices/' + id)
      await alert('DayMarck: rinnovo non pagato', `Il rinnovo di ${inv.customer_email} non è andato a buon fine. Stripe riproverà da solo.`)
      return json({ ok: true })
    }
    return json({ ok: true, ignored: ev.type })
  } catch (e) {
    console.error('dm webhook', ev.type, e instanceof Error ? e.message : e)
    await undo()
    return json({ error: 'retry' }, 500)
  }

  // ----- invoice on Fatture in Cloud (Myvikon S.r.l.) -----
  async function ficInvoice(inv: Record<string, any>, uid: string, plan: string, period: string) {
    if (!Deno.env.get('FIC_TOKEN')) throw new Error('FIC_TOKEN mancante')
    const cid = c.fic_company_id ?? '1645252'
    const cus = await stripe('customers/' + inv.customer)
    const addr = inv.customer_address ?? cus.address ?? {}
    const country = String(addr.country ?? 'IT').toUpperCase()
    const taxIds = (inv.customer_tax_ids ?? []) as { type: string; value: string }[]
    const vatId = taxIds.find((t) => /vat|eu_vat|it_/.test(t.type))?.value ?? ''
    const { data: fl } = await sb.from('user_flags').select('tax_code').eq('user_id', uid).maybeSingle()
    const taxCode = fl?.tax_code ?? ''
    const business = !!vatId
    const it = country === 'IT'
    // VAT: 22% in Italy; outside Italy no Italian VAT (reverse charge / non soggetta art. 7-ter), as decided by Myvikon.
    const vt = await fic(`/c/${cid}/info/vat_types`)
    const list = (vt?.data ?? []) as { id: number; value: number; e_invoice?: boolean; ei_type?: string; is_disabled?: boolean; description?: string; notes?: string }[]
    let vat = it ? list.find((v) => v.value === 22 && !v.is_disabled && !v.ei_type) ?? list.find((v) => v.value === 22) : list.find((v) => !v.is_disabled && /^N2\.1/.test(String(v.ei_type ?? ''))) ?? list.find((v) => /7-ter|7 ter/i.test(String(v.description ?? '') + String(v.notes ?? '')))
    let warn = ''
    if (!vat) { vat = list.find((v) => v.value === 22); warn += 'Aliquota per estero (N2.1 / art. 7-ter) non trovata: controlla l’IVA. ' }
    const pa = await fic(`/c/${cid}/settings/payment_accounts`).catch(() => null)
    const account = (pa?.data ?? [])[0]
    const name = cus.name || inv.customer_name || inv.customer_email
    const gross = inv.amount_paid / 100
    const cur = String(inv.currency).toUpperCase()
    const today = new Date().toISOString().slice(0, 10)
    const desc = `DayMarck ${PLAN_NAME[plan] ?? plan} – abbonamento ${period === 'y' ? 'annuale' : 'trimestrale'}` + (inv.lines?.data?.[0]?.period ? ` dal ${new Date(inv.lines.data[0].period.start * 1000).toLocaleDateString('it-IT')} al ${new Date(inv.lines.data[0].period.end * 1000).toLocaleDateString('it-IT')}` : '')
    const eInvoice = it
    if (it && !business && !taxCode) warn += 'Manca il codice fiscale del cliente privato: completa la fattura elettronica prima dell’invio allo SDI. '
    const doc: Record<string, unknown> = {
      type: 'invoice',
      entity: {
        name, vat_number: vatId ? vatId.replace(/^IT/i, '') : '', tax_code: taxCode || '', email: inv.customer_email,
        address_street: [addr.line1, addr.line2].filter(Boolean).join(' '), address_postal_code: addr.postal_code ?? '', address_city: addr.city ?? '', address_province: it ? String(addr.state ?? '').slice(0, 2).toUpperCase() : '',
        country_iso: country, ei_code: it ? '0000000' : 'XXXXXXX', type: business ? 'company' : 'person',
      },
      date: today,
      currency: cur === 'EUR' ? { id: 'EUR' } : { id: cur },
      use_gross_prices: true,
      items_list: [{ name: desc, qty: 1, gross_price: gross, vat: { id: vat?.id } }],
      payments_list: [{ amount: gross, due_date: today, paid_date: today, status: 'paid', ...(account ? { payment_account: { id: account.id } } : {}) }],
      e_invoice: eInvoice,
      ...(eInvoice ? { ei_data: { payment_method: 'MP08' } } : {}),
      notes: !it ? (business && EU.includes(country) ? 'Operazione non soggetta ad IVA ai sensi dell’art. 7-ter DPR 633/72 – inversione contabile (reverse charge).' : 'Operazione non soggetta ad IVA ai sensi dell’art. 7-ter DPR 633/72.') : '',
    }
    if (cur !== 'EUR') warn += `Fattura in ${cur}: controlla il cambio. `
    const created = await fic(`/c/${cid}/issued_documents`, { data: doc })
    const d = created?.data ?? {}
    let sent = false
    if (eInvoice && !warn) {
      try { await fic(`/c/${cid}/issued_documents/${d.id}/e_invoice/send`, { data: {} }); sent = true } catch (e) { warn += 'Invio allo SDI non riuscito: ' + (e instanceof Error ? e.message : '') }
    }
    if (inv.customer_email && d.url) {
      const en = country !== 'IT'
      await mail(inv.customer_email, en ? `DayMarck: invoice no. ${d.number}` : `DayMarck: fattura n. ${d.number}`,
        en ? `Hi,\n\nhere is the invoice for your DayMarck subscription (${gross.toFixed(2)} ${cur}):\n${d.url}\n\nThank you!\n— DayMarck · Myvikon S.r.l.` : `Ciao,\n\necco la fattura del tuo abbonamento DayMarck (${gross.toFixed(2).replace('.', ',')} ${cur === 'EUR' ? '€' : cur}):\n${d.url}\n\nGrazie!\n— DayMarck · Myvikon S.r.l.`, 'dm-inv-' + inv.id)
    }
    return { id: d.id, number: String(d.number ?? ''), sent, warn: warn || null }
  }
})
