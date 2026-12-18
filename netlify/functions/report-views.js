// POST /api/report-views  { tenant, email, code }  → checks the access code, logs one dashboard open
// POST /api/report-views  { tenant, token }        → a Leegra Pulse sign-in token instead of the code:
//      Leegra staff (any client) and that client's own users get in
// GET  /api/report-views?tenant=PH-201            → { total, people: [ { name, count, last } ] }  (name = email)
//      Leegra super user only (Authorization: Bearer <Pulse token>).
// Access code: set PH_DASHBOARD_CODE in Netlify → Environment variables (falls back to the default below).
// Append-only: one blob per view in Netlify Blobs.

const { blobsStore } = require('./_lib/records');
const jwt = require('./_lib/jwt');

// Email Chris when a Philips user (anyone not on the Leegra team) opens the
// dashboard. Uses the same Resend key as the login codes. Never blocks sign-in.
const NOTIFY_TO = () => String(process.env.DASHBOARD_NOTIFY_EMAIL || 'chris@leegra.co.za').trim();
async function notifySignIn(tenant, email, how) {
  const key = process.env.RESEND_API_KEY;
  if (!key) { console.error('RESEND_API_KEY not set: no sign-in alert sent for', email); return; }
  const when = new Date(Date.now() + 2 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' (SAST)';
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.OTP_FROM_EMAIL || 'Leegra Pulse <onboarding@resend.dev>',
        to: NOTIFY_TO(),
        subject: `Philips dashboard: ${email} signed in`,
        html: `<p><b>${email}</b> opened the Philips PH dashboard.</p><p>When: ${when}<br>Signed in with: ${how}</p><p><a href="https://leegra-pulse.netlify.app/reports/philips/">Open the dashboard</a> to see all views.</p>`,
      }),
    });
    if (!r.ok) console.error('sign-in alert failed', r.status, await r.text());
  } catch (e) { console.error('sign-in alert threw', e && e.message); }
}

const TENANTS = ['PH-201'];
const CODE = () => String(process.env.PH_DASHBOARD_CODE || 'PHILIPS2026').trim().toUpperCase();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const json = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });

exports.handler = async (event) => {
  if (event.httpMethod === 'GET') {
    const tenant = (event.queryStringParameters?.tenant || 'PH-201').trim().toUpperCase();
    if (!TENANTS.includes(tenant)) return json(404, { error: 'Unknown tenant' });
    // Who opened the dashboard: Leegra super user only.
    const viewer = jwt.fromAuthHeader(event);
    const VIEWS_ALLOWED = ['chris@leegra.co.za', 'gordon@leegra.co.za'];
    if (!viewer || !(viewer.role === 'leegra_super_admin' || VIEWS_ALLOWED.includes(String(viewer.email || '').toLowerCase()))) return json(403, { error: 'Chris and Gordon only' });
    try {
      const store = blobsStore(`report-views-${tenant}`);
      const { blobs } = await store.list();
      const rows = (await Promise.all(blobs.map(b => store.get(b.key, { type: 'json' })))).filter(Boolean);
      const by = {};
      // Chris's own count starts again from 18 Dec 2026 09:00 SAST.
      const RESET = { 'chris@leegra.co.za': '2026-12-18T07:00:00.000Z' };
      rows.forEach(r => {
        if (RESET[r.email] && String(r.at) < RESET[r.email]) return;
        // Chris: admin-code sign-ins are listed separately from his own email-code sign-ins.
        const key = (r.email === 'chris@leegra.co.za' && r.via === 'admin code') ? 'admin:chris@leegra.co.za' : (r.email || r.name || 'unknown');
        const p = by[key] || (by[key] = { name: key, count: 0, last: null, shared: 0 });
        p.count += 1;
        if (r.via === 'shared code') p.shared = (p.shared || 0) + 1;
        if (!p.last || r.at > p.last) p.last = r.at;
      });
      // People who should be using the dashboard show even with 0 sign-ins.
      const EXPECTED = String(process.env.DASHBOARD_EXPECTED_USERS || 'chris@leegra.co.za,jairus.reddy@philips.com,ronald.james@philips.com,nishay@leegrapulse.co.za,deante.pillay@leegra.co.za')
        .split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
      for (const e of EXPECTED) if (!by[e]) by[e] = { name: e, count: 0, last: null };
      // Left out of the list for now.
      const HIDDEN = String(process.env.DASHBOARD_HIDDEN_USERS || 'nikki@leegra.co.za,gordon@leegra.co.za,status-check@leegra.co.za').split(',').map(e => e.trim().toLowerCase());
      for (const h of HIDDEN) delete by[h];
      if (!by['admin:chris@leegra.co.za']) by['admin:chris@leegra.co.za'] = { name: 'admin:chris@leegra.co.za', count: 0, last: null };
      by['admin:chris@leegra.co.za'].label = 'Admin (Chris, admin code)';
      if (by['chris@leegra.co.za']) by['chris@leegra.co.za'].label = 'chris@leegra.co.za (email code)';
      // Failed sign-ins and connection errors, newest first (proof of what happened).
      let problems = [];
      try {
        const fs = blobsStore(`report-signin-problems-${tenant}`);
        const { blobs: fb } = await fs.list();
        problems = (await Promise.all(fb.map(b => fs.get(b.key, { type: 'json' })))).filter(Boolean).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 100);
      } catch (e) {}
      const people = Object.values(by).sort((a, b) => (b.count > 0) - (a.count > 0) || (a.last < b.last ? 1 : -1));
      return json(200, { tenant, total: rows.length, people, problems, checkedAt: new Date().toISOString() });
    } catch (err) {
      return json(200, { tenant, total: 0, people: [], error: 'views unavailable' });
    }
  }

  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  const tenant = String(body.tenant || 'PH-201').trim().toUpperCase();
  if (!TENANTS.includes(tenant)) return json(400, { error: 'Unknown tenant' });
  const logProblem = async (who, what) => {
    try {
      const at = new Date().toISOString();
      await blobsStore(`report-signin-problems-${tenant}`).setJSON(`${at.replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`,
        { at, email: String(who || '').trim().toLowerCase().slice(0, 120) || 'unknown', problem: String(what).slice(0, 200), ua: String(event.headers?.['user-agent'] || '').slice(0, 160) });
    } catch (e) {}
  };
  // The page reports a connection error it hit (e.g. "No connection").
  if (body.problem) { await logProblem(body.email, 'Page error: ' + body.problem); return json(200, { ok: true }); }
  let email, role = 'viewer';
  if (body.token) {
    const claims = jwt.verify(String(body.token));
    const allowed = claims && (String(claims.role || '').startsWith('leegra_') || claims.tenantCode === tenant);
    if (!allowed) { await logProblem(claims && claims.email, 'Sign-in token not valid for this dashboard'); return json(401, { error: 'Please sign in again.' }); }
    email = String(claims.email || '').trim().toLowerCase().slice(0, 120) || 'leegra';
    role = String(claims.role || 'client');
  } else {
    email = String(body.email || '').trim().toLowerCase().slice(0, 120);
    const code = String(body.code || '').trim().toUpperCase();
    if (!EMAIL_RE.test(email)) { await logProblem(email, 'Invalid email typed'); return json(400, { error: 'Enter a valid email address.' }); }
    if (code !== CODE()) { await logProblem(email, 'Wrong code typed'); return json(401, { error: 'That code is not right. Use the newest code from your email.' }); }
  }

  if (!body.silent && !role.startsWith('leegra_')) {
    await notifySignIn(tenant, email, body.token ? 'their Leegra Pulse code' : 'the dashboard access code');
  }
  if (!body.silent) {
    const at = new Date().toISOString();
    const id = `${at.replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`;
    const ua = String(event.headers?.['user-agent'] || '').slice(0, 200);
    await blobsStore(`report-views-${tenant}`).setJSON(id, { id, email, at, ua, via: body.token ? (['admin code', 'email code', 'personal code'].includes(body.via) ? body.via : 'personal code') : 'shared code' });
  }
  return json(200, { ok: true, email, role });
};
