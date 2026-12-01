// POST /api/report-views  { tenant, email, code }  → checks the access code, logs one dashboard open
// POST /api/report-views  { tenant, token }        → a Leegra Pulse sign-in token instead of the code:
//      Leegra staff (any client) and that client's own users get in
// GET  /api/report-views?tenant=PH-201            → { total, people: [ { name, count, last } ] }  (name = email)
// Access code: set PH_DASHBOARD_CODE in Netlify → Environment variables (falls back to the default below).
// Append-only: one blob per view in Netlify Blobs.

const { blobsStore } = require('./_lib/records');
const jwt = require('./_lib/jwt');

const TENANTS = ['PH-201'];
const CODE = () => String(process.env.PH_DASHBOARD_CODE || 'PHILIPS2026').trim().toUpperCase();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const json = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });

exports.handler = async (event) => {
  if (event.httpMethod === 'GET') {
    const tenant = (event.queryStringParameters?.tenant || 'PH-201').trim().toUpperCase();
    if (!TENANTS.includes(tenant)) return json(404, { error: 'Unknown tenant' });
    try {
      const store = blobsStore(`report-views-${tenant}`);
      const { blobs } = await store.list();
      const rows = (await Promise.all(blobs.map(b => store.get(b.key, { type: 'json' })))).filter(Boolean);
      const by = {};
      rows.forEach(r => {
        const key = r.email || r.name || 'unknown';
        const p = by[key] || (by[key] = { name: key, count: 0, last: null });
        p.count += 1;
        if (!p.last || r.at > p.last) p.last = r.at;
      });
      const people = Object.values(by).sort((a, b) => (a.last < b.last ? 1 : -1));
      return json(200, { tenant, total: rows.length, people });
    } catch (err) {
      return json(200, { tenant, total: 0, people: [], error: 'views unavailable' });
    }
  }

  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  const tenant = String(body.tenant || 'PH-201').trim().toUpperCase();
  if (!TENANTS.includes(tenant)) return json(400, { error: 'Unknown tenant' });
  let email;
  if (body.token) {
    const claims = jwt.verify(String(body.token));
    const allowed = claims && (String(claims.role || '').startsWith('leegra_') || claims.tenantCode === tenant);
    if (!allowed) return json(401, { error: 'Please sign in again.' });
    email = String(claims.email || '').trim().toLowerCase().slice(0, 120) || 'leegra';
  } else {
    email = String(body.email || '').trim().toLowerCase().slice(0, 120);
    const code = String(body.code || '').trim().toUpperCase();
    if (!EMAIL_RE.test(email)) return json(400, { error: 'Enter a valid email address.' });
    if (code !== CODE()) return json(401, { error: 'That code is not right. Use the newest code from your email.' });
  }

  if (!body.silent) {
    const at = new Date().toISOString();
    const id = `${at.replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`;
    const ua = String(event.headers?.['user-agent'] || '').slice(0, 200);
    await blobsStore(`report-views-${tenant}`).setJSON(id, { id, email, at, ua });
  }
  return json(200, { ok: true, email });
};
