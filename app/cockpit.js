/* «Cockpit» — movimento e luce per le aree Admin/Tecnico (Myvikon S.r.l.).
   Si accende solo quando nella pagina c'è l'elemento indicato in data-when (l'area Admin/Tecnico):
   altrimenti non disegna nulla. Effetti: sfondo di particelle collegate che si scansano al passaggio del dito/mouse,
   KPI con bordo percorso dalla luce, riflesso e inclinazione 3D, numeri che scorrono come un contatore fino al
   valore vero (il testo finale resta identico), luce che segue il puntatore sulle carte, onda sui pulsanti,
   pulsanti principali con sfumatura che scorre, scintille quando compare un messaggio di conferma.
   Solo decorazione: non tocca dati né logica. Con «riduci movimento» non parte.
   Configurazione con gli attributi dello <script>:
     data-colors  tre colori separati da virgola (esadecimali o variabili CSS come --accent)
     data-when    selettore che indica che si è nell'area Admin/Tecnico
     data-kpis    selettore dei riquadri numerici
     data-cards   selettore delle carte
     data-btns    selettore dei pulsanti principali (sfumatura)
     data-titles  selettore dei titoli di sezione (sottolineatura luminosa)
     data-toast   selettore dei messaggi a comparsa (scintille quando appaiono, tranne quelli di errore)
     data-err     selettore dei messaggi di errore da escludere (facoltativo)
     data-fx      "0" per non disegnare lo sfondo di particelle (app che hanno già un loro sfondo animato) */
(function () {
  'use strict';
  var me = document.currentScript, C = (me && me.dataset) || window.COCKPIT || {};
  var RM = false, HOVER = false;
  try { RM = matchMedia('(prefers-reduced-motion: reduce)').matches; HOVER = matchMedia('(hover: hover) and (pointer: fine)').matches; } catch (e) { /* niente */ }
  if (RM || window.__cockpit) return;
  window.__cockpit = true;
  var root = document.documentElement, on = false;
  var sel = function (k, d) { return (C[k] || d || '').trim(); };
  var WHEN = sel('when', 'body'), KPIS = sel('kpis'), CARDS = sel('cards'), BTNS = sel('btns'), TITLES = sel('titles'), TOAST = sel('toast'), ERR = sel('err');
  var BAD = /errore|error|non riusc|impossibil|sbagliat|non valid|negat|rifiut|fallit|failed|invalid|denied/i;

  function colori() {
    return sel('colors', '#2f7bff,#2ecc5a,#7a5cff').split(',').map(function (c) {
      c = c.trim();
      if (c.indexOf('--') === 0) { var v = getComputedStyle(root).getPropertyValue(c).trim(); return v || '#2f7bff'; }
      return c;
    });
  }
  function rgb(c) {
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c);
    if (m) { var h = m[1]; if (h.length === 3) h = h.replace(/./g, '$&$&'); var n = parseInt(h, 16); return (n >> 16) + ',' + ((n >> 8) & 255) + ',' + (n & 255); }
    var r = /rgba?\(([^)]+)\)/.exec(c); return r ? r[1].split(',').slice(0, 3).join(',') : '47,123,255';
  }
  function scuro() {
    var t = root.getAttribute('data-theme');
    if (t === 'dark') return true; if (t === 'light') return false;
    var b = getComputedStyle(document.body).backgroundColor, m = /(\d+),\s*(\d+),\s*(\d+)/.exec(b);
    if (!m || /rgba\(.*,\s*0\)/.test(b)) { try { return matchMedia('(prefers-color-scheme: dark)').matches; } catch (e) { return false; } }
    return (+m[1] * .3 + +m[2] * .59 + +m[3] * .11) < 110;
  }
  function tinte() {
    var c = colori();
    root.style.setProperty('--ck-1', c[0]); root.style.setProperty('--ck-2', c[1] || c[0]); root.style.setProperty('--ck-3', c[2] || c[1] || c[0]);
    return c;
  }

  /* ---------- sfondo di particelle ---------- */
  var cv = document.createElement('canvas'), x = C.fx === '0' ? null : cv.getContext && cv.getContext('2d');
  cv.id = 'ck-fx'; cv.setAttribute('aria-hidden', 'true');
  var W = 0, H = 0, dp = Math.min(1.5, window.devicePixelRatio || 1), P = [], M = { x: -9999, y: -9999 }, COL = [], loop = false;
  function size() { W = cv.width = Math.round(innerWidth * dp); H = cv.height = Math.round(innerHeight * dp); cv.style.width = innerWidth + 'px'; cv.style.height = innerHeight + 'px'; }
  function seed() {
    var n = Math.max(20, Math.min(64, Math.round(innerWidth / 22))); P = [];
    for (var i = 0; i < n; i++) P.push({ x: Math.random() * W, y: Math.random() * H, vx: (Math.random() - .5) * .3 * dp, vy: -(.1 + Math.random() * .4) * dp, r: (.8 + Math.random() * 1.8) * dp, k: i % 3 });
  }
  function step() {
    if (!on) { loop = false; x.clearRect(0, 0, W, H); return; }
    if (document.hidden) { setTimeout(step, 700); return; }
    var dk = scuro(), la = dk ? .2 : .12, pa = dk ? .85 : .5, D = 130 * dp, R2 = Math.pow(110 * dp, 2), i, j;
    x.clearRect(0, 0, W, H);
    for (i = 0; i < P.length; i++) {
      var p = P[i]; p.x += p.vx; p.y += p.vy;
      var dx = p.x - M.x, dy = p.y - M.y, dd = dx * dx + dy * dy;
      if (dd < R2) { var f = 1.8 / Math.sqrt(dd || 1); p.x += dx * f; p.y += dy * f; }
      if (p.y < -20) { p.y = H + 20; p.x = Math.random() * W; }
      if (p.x < -20) p.x = W + 20; else if (p.x > W + 20) p.x = -20;
    }
    x.lineWidth = .8 * dp;
    for (i = 0; i < P.length; i++) for (j = i + 1; j < P.length; j++) {
      var A = P[i], B = P[j], ex = A.x - B.x, ey = A.y - B.y, d2 = ex * ex + ey * ey;
      if (d2 < D * D) { x.strokeStyle = 'rgba(' + COL[A.k] + ',' + ((1 - Math.sqrt(d2) / D) * la).toFixed(3) + ')'; x.beginPath(); x.moveTo(A.x, A.y); x.lineTo(B.x, B.y); x.stroke(); }
    }
    for (i = 0; i < P.length; i++) {
      var q = P[i], g = x.createRadialGradient(q.x, q.y, 0, q.x, q.y, q.r * 4);
      g.addColorStop(0, 'rgba(' + COL[q.k] + ',' + pa + ')'); g.addColorStop(1, 'rgba(' + COL[q.k] + ',0)');
      x.fillStyle = g; x.beginPath(); x.arc(q.x, q.y, q.r * 4, 0, 6.3); x.fill();
    }
    requestAnimationFrame(step);
  }

  /* ---------- numeri che scorrono ---------- */
  function roll(el) {
    var fin = el.textContent;
    if (el.hasAttribute('data-ckr') || !/\d/.test(fin) || fin.length > 24 || el.getAttribute('data-ck') === fin) return;
    el.setAttribute('data-ck', fin); el.setAttribute('data-ckr', '');
    var pos = [], i;
    for (i = 0; i < fin.length; i++) if (/\d/.test(fin[i])) pos.push(i);
    var t0 = performance.now(), dur = 600 + pos.length * 70, scritto = fin;
    (function f(t) {
      if (el.textContent !== scritto) { el.removeAttribute('data-ckr'); el.setAttribute('data-ck', el.textContent); return; }
      var k = Math.min(1, (t - t0) / dur), fissi = Math.floor(k * (pos.length + 1)), s = fin.split('');
      for (var j = fissi; j < pos.length; j++) s[pos[j]] = String(Math.floor(Math.random() * 10));
      scritto = k >= 1 ? fin : s.join(''); el.textContent = scritto;
      if (k < 1) requestAnimationFrame(f); else el.removeAttribute('data-ckr');
    })(t0);
  }
  // nel riquadro, il numero è la foglia con cifre e il carattere più grande
  function numero(k) {
    var best = null, bs = 0;
    [].forEach.call(k.querySelectorAll('*'), function (n) {
      if (n.children.length || !/\d/.test(n.textContent)) return;
      var s = parseFloat(getComputedStyle(n).fontSize) || 0;
      if (s > bs) { bs = s; best = n; }
    });
    return best;
  }
  // il bordo luminoso ha bisogno di un fondo pieno: se il riquadro è trasparente o «di vetro» si usa il primo fondo
  // pieno sotto di lui, e la sua tinta di vetro resta sopra
  function alpha(c) { var m = /rgba?\(([^)]+)\)/.exec(c || ''); if (!m) return { a: 0 }; var p = m[1].split(',').map(Number); return { a: p.length > 3 ? p[3] : 1, rgb: 'rgb(' + p[0] + ',' + p[1] + ',' + p[2] + ')', raw: c }; }
  function fondo(k) {
    var own = alpha(getComputedStyle(k).backgroundColor);
    if (own.a >= .85) { k.style.setProperty('--ck-bg', own.rgb); return; }
    if (own.a > 0) k.style.setProperty('--ck-tint', own.raw);
    for (var e = k.parentElement; e; e = e.parentElement) { var f = alpha(getComputedStyle(e).backgroundColor); if (f.a >= .85) { k.style.setProperty('--ck-bg', f.rgb); return; } }
    k.style.setProperty('--ck-bg', scuro() ? '#121212' : '#ffffff');
  }
  function tagga(s, c) { if (s) try { [].forEach.call(document.querySelectorAll(s), function (e) { if (!e.classList.contains(c)) e.classList.add(c); }); } catch (e) { /* selettore non valido */ } }
  function scan() {
    var ora = false;
    try { ora = !!document.querySelector(WHEN); } catch (e) { ora = false; }
    if (ora !== on) {
      on = ora; root.classList.toggle('ck-on', on);
      if (on) { COL = tinte().map(rgb); if (x && !loop) { loop = true; requestAnimationFrame(step); } }
    }
    if (!on) return;
    tagga(CARDS, 'ck-card'); tagga(BTNS, 'ck-btn'); tagga(TITLES, 'ck-title');
    if (KPIS) try {
      [].forEach.call(document.querySelectorAll(KPIS), function (k, i) {
        if (!k.classList.contains('ck-kpi')) { k.classList.add('ck-kpi'); k.style.setProperty('--ck-d', (-(i % 3) * 2) + 's'); fondo(k); }
        var n = numero(k); if (n) { n.classList.add('ck-num'); roll(n); }
      });
    } catch (e) { /* niente */ }
  }

  /* ---------- scintille ---------- */
  var last = { x: innerWidth / 2, y: innerHeight / 2, t: 0 }, visti = typeof WeakMap === 'function' ? new WeakMap() : null;
  function burst(X, Y) {
    var c = colori().concat(['#ffffff']);
    for (var i = 0; i < 30; i++) {
      var s = document.createElement('i'), a = Math.random() * Math.PI * 2, d = 50 + Math.random() * 130, z = 3 + Math.random() * 6, col = c[i % c.length];
      s.className = 'ck-spark';
      s.style.cssText = 'left:' + X + 'px;top:' + Y + 'px;width:' + z + 'px;height:' + z + 'px;background:' + col + ';color:' + col + ';--dx:' + (Math.cos(a) * d) + 'px;--dy:' + (Math.sin(a) * d - 30) + 'px';
      document.body.appendChild(s);
      setTimeout(function (el) { return function () { el.remove(); }; }(s), 950);
    }
  }
  window.ckBurst = burst;
  function brindisi() {
    if (!on || !TOAST || !visti) return;
    try {
      [].forEach.call(document.querySelectorAll(TOAST), function (t) {
        var cs = getComputedStyle(t), rr = t.getBoundingClientRect();
        var vis = !t.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > .05 && rr.width > 0 && rr.height > 0 && t.textContent.trim();
        var key = vis ? t.textContent.trim() : '';
        if (!vis) { visti.set(t, ''); return; }
        if (visti.get(t) === key) return;
        visti.set(t, key);
        if (BAD.test(t.textContent) || (ERR && t.matches(ERR))) return;
        if (Date.now() - last.t < 4000) burst(last.x, last.y);
        else { var r = t.getBoundingClientRect(); burst(r.left + r.width / 2, r.top + r.height / 2); }
      });
    } catch (e) { /* niente */ }
  }

  /* ---------- avvio ---------- */
  function avvia() {
    if (x) { document.body.insertBefore(cv, document.body.firstChild); size(); seed(); addEventListener('resize', size); }
    addEventListener('pointermove', function (e) { M.x = e.clientX * dp; M.y = e.clientY * dp; }, { passive: true });
    addEventListener('pointerdown', function (e) {
      last = { x: e.clientX, y: e.clientY, t: Date.now() };
      if (!on) return;
      var b = e.target.closest && e.target.closest('button,.btn,[role="button"]');
      if (!b || b.disabled) return;
      var r = b.getBoundingClientRect(), s = document.createElement('span');
      s.className = 'ck-rip'; s.style.left = (e.clientX - r.left) + 'px'; s.style.top = (e.clientY - r.top) + 'px';
      b.classList.add('ck-ripple'); b.appendChild(s); setTimeout(function () { s.remove(); }, 650);
    }, { passive: true, capture: true });
    var tilted = null;
    document.addEventListener('pointermove', function (e) {
      if (!on) return;
      var el = e.target.closest && e.target.closest('.ck-card,.ck-kpi');
      if (tilted && tilted !== el) { tilted.style.transform = ''; tilted = null; }
      if (!el) return;
      var r = el.getBoundingClientRect();
      el.style.setProperty('--mx', (e.clientX - r.left) + 'px'); el.style.setProperty('--my', (e.clientY - r.top) + 'px');
      if (HOVER && el.classList.contains('ck-kpi')) {
        var px = (e.clientX - r.left) / r.width, py = (e.clientY - r.top) / r.height;
        el.style.transform = 'perspective(700px) rotateX(' + ((.5 - py) * 9).toFixed(2) + 'deg) rotateY(' + ((px - .5) * 11).toFixed(2) + 'deg) translateY(-3px)';
        tilted = el;
      }
    }, { passive: true });
    var tm = 0;
    if (window.MutationObserver) new MutationObserver(function () { clearTimeout(tm); tm = setTimeout(function () { scan(); brindisi(); setTimeout(brindisi, 380); }, 70); })
      .observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'data-theme'] });
    new MutationObserver(function () { if (on) COL = tinte().map(rgb); }).observe(root, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    scan();
  }
  if (document.body) avvia(); else document.addEventListener('DOMContentLoaded', avvia);
})();
