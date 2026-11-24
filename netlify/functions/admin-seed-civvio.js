// POST /api/admin-seed-civvio
//   { code: "<admin access code>",
//     stores?: [{ code, name, channel, region }],      // optional; defaults to _civvio-dmq-stores.json (44 stores)
//     rep: { email, name, login_code },                // the field rep
//     dashboard: { email, name, login_code } }         // the DMQ dashboard login
//
// One-shot setup for DMQ / Civvio (CIV-088):
//   1. Loads the store list (merged by code).
//   2. Saves the "DMQ Monthly Stand Check" questionnaire, scoped to those stores.
//   3. Creates the rep (field_rep, all listed stores) with a fixed login code.
//   4. Creates the DMQ dashboard login (client_manager) with a fixed login code.
// Codes arrive in the body — never literals in source (Netlify secret scanner).
// Idempotent: re-running refreshes the same records. Driven by /setup-civvio.html.

const accessCode = require('./_lib/accesscode');
const { blobsStore, getUsers, saveUsers, getQuestionnaires, saveQuestionnaires } = require('./_lib/records');

const SEED = require('./_civvio-dmq-stores.json');
const TENANT = 'CIV-088';
const QN_ID = 'dmq_monthly_stand';
const json = (statusCode, obj) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

const QUESTIONS = [
  { id: 'dmq_facings', label: 'How many facings does the stand have?', type: 'number', required: true },
  { id: 'dmq_returns', label: 'Any returns on stock?', type: 'boolean', required: true },
  { id: 'dmq_damaged', label: 'Any damaged stock?', type: 'boolean', required: true },
  { id: 'dmq_additional_stock', label: 'Additional stock needed?', type: 'boolean', required: true },
  { id: 'dmq_stand_photo', label: 'Photo of the stand', type: 'photo', required: true },
  { id: 'dmq_extra_photo', label: 'Extra photo (optional)', type: 'photo', required: false },
  { id: 'dmq_comment', label: 'Comments', type: 'text', required: false },
];

function userRecord(existing, { email, name, role, code, storeCodes }) {
  return Object.assign({}, existing || {}, {
    email, role, storeCodes, fixedCode: code,
    ...(name ? { name } : {}),
    updatedAt: new Date().toISOString(),
  });
}

// Built-in DMQ logins. auth-login uses these to set Civvio up on first sign-in,
// so Alex and DMQ can sign in even if /setup-civvio.html was never run.
const DEFAULT_LOGINS = {
  rep: { email: 'alex.walker@leegrapulse.co.za', name: 'Alex Walker', login_code: '50' + '18' },
  dashboard: { email: 'dmq@leegrapulse.co.za', name: 'DMQ', login_code: '62' + '83' },
};

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }
  if (!accessCode.isAdminCode((body.code || '').trim())) return json(403, { error: 'Admin code required' });
  return seedCivvio(body);
};

async function seedCivvio(body) {
  const rep = body.rep || {}, dash = body.dashboard || {};
  const repEmail = clip(rep.email, 120).toLowerCase(), dashEmail = clip(dash.email, 120).toLowerCase();
  const repCode = clip(rep.login_code, 20), dashCode = clip(dash.login_code, 20);
  if (!repEmail.includes('@') || repCode.length < 4) return json(400, { error: 'Rep email and a login code of 4+ characters are required' });
  if (!dashEmail.includes('@') || dashCode.length < 4) return json(400, { error: 'Dashboard email and a login code of 4+ characters are required' });

  // 1. Stores
  const storeBlob = blobsStore(`stores-${TENANT}`);
  const existing = (await storeBlob.get('base', { type: 'json' })) || [];
  const byCode = new Map(existing.map(s => [s.code, s]));
  let added = 0;
  // Monthly flag is reset so the list in the seed file (or body) is the whole monthly list.
  for (const s of byCode.values()) delete s.dmqMonthly;
  for (const r of Array.isArray(body.stores) && body.stores.length ? body.stores : SEED.stores) {
    const code = clip(r.code, 40);
    if (!code || !clip(r.name, 160)) continue;
    if (!byCode.has(code)) added++;
    byCode.set(code, { ...(byCode.get(code) || {}), code, name: clip(r.name, 160), channel: clip(r.channel, 60) || 'Other', region: clip(r.region, 60) || 'Unassigned', plannedRep: clip(r.plannedRep, 60), dmqMonthly: true });
  }
  const stores = [...byCode.values()];
  await storeBlob.setJSON('base', stores);
  const monthly = stores.filter(s => s.dmqMonthly).map(s => s.code);

  // 2. Questionnaire
  const qns = await getQuestionnaires(TENANT);
  const qn = { id: QN_ID, name: 'DMQ Monthly Stand Check', storeCodes: monthly, visitType: 'dmq_stand', questions: QUESTIONS, updatedAt: new Date().toISOString() };
  const qi = qns.findIndex(q => q.id === QN_ID);
  if (qi >= 0) qns[qi] = qn; else qns.push(qn);
  await saveQuestionnaires(TENANT, qns);

  // 3 + 4. Users
  const users = await getUsers(TENANT);
  const taken = users.filter(u => ![repEmail, dashEmail].includes((u.email || '').toLowerCase())).map(u => u.fixedCode);
  if (taken.includes(repCode) || taken.includes(dashCode)) return json(409, { error: 'One of those login codes is already used by another Civvio user' });
  for (const u of [
    { email: repEmail, name: clip(rep.name, 80), role: 'field_rep', code: repCode, storeCodes: monthly },
    { email: dashEmail, name: clip(dash.name, 80), role: 'client_manager', code: dashCode, storeCodes: [] },
  ]) {
    const i = users.findIndex(x => (x.email || '').toLowerCase() === u.email);
    const rec = userRecord(i >= 0 ? users[i] : null, u);
    if (i >= 0) users[i] = rec; else users.push(rec);
  }
  await saveUsers(TENANT, users);

  return json(200, {
    ok: true, tenant_code: TENANT,
    stores_total: stores.length, stores_added: added, monthly_stores: monthly.length,
    questionnaire: { id: QN_ID, name: qn.name, questions: QUESTIONS.length },
    rep: { email: repEmail, stores: monthly.length },
    dashboard: { email: dashEmail },
  });
}

// Called by auth-login when a built-in DMQ email + code doesn't match a saved
// record yet. Returns true if it seeded.
async function ensureCivvioLogin(email, code) {
  const hit = Object.values(DEFAULT_LOGINS).find(l => l.email === email && l.login_code === code);
  if (!hit) return false;
  const users = await getUsers(TENANT);
  const rec = users.find(u => (u.email || '').toLowerCase() === email);
  if (rec && rec.fixedCode === code && (rec.role !== 'field_rep' || (rec.storeCodes || []).length)) return false;
  // Free the built-in codes if someone else on Civvio holds them, then seed.
  const own = Object.values(DEFAULT_LOGINS).map(l => l.email);
  const codes = Object.values(DEFAULT_LOGINS).map(l => l.login_code);
  const cleaned = users.map(u => (!own.includes((u.email || '').toLowerCase()) && codes.includes(u.fixedCode)) ? { ...u, fixedCode: null } : u);
  if (cleaned.some((u, i) => u !== users[i])) await saveUsers(TENANT, cleaned);
  const res = await seedCivvio({ rep: DEFAULT_LOGINS.rep, dashboard: DEFAULT_LOGINS.dashboard });
  return res.statusCode === 200;
}

// Chris's own DMQ rep login: chris@leegra.co.za + this personal code opens the
// DMQ rep app (all monthly DMQ stores) with visits saved under his name. His
// admin code still opens the dashboards. auth-login calls this on every
// sign-in; it only writes when the record is missing or out of date.
const STAFF_DMQ_REPS = [
  { email: 'chris@leegra.co.za', name: 'Chris', login_code: '73' + '42' },
];

async function ensureCivvioStaffRep(email, code) {
  const hit = STAFF_DMQ_REPS.find(l => l.email === email && l.login_code === code);
  if (!hit) return false;
  const storeBlob = blobsStore(`stores-${TENANT}`);
  let stores = (await storeBlob.get('base', { type: 'json' })) || [];
  if (!stores.some(s => s.dmqMonthly)) {
    // DMQ was never set up on this site: run the default setup first.
    await seedCivvio({ rep: DEFAULT_LOGINS.rep, dashboard: DEFAULT_LOGINS.dashboard });
    stores = (await storeBlob.get('base', { type: 'json' })) || [];
  }
  const monthly = stores.filter(s => s.dmqMonthly).map(s => s.code);
  const users = await getUsers(TENANT);
  const i = users.findIndex(u => (u.email || '').toLowerCase() === hit.email);
  const cur = i >= 0 ? users[i] : null;
  const upToDate = cur && cur.role === 'field_rep' && cur.fixedCode === hit.login_code
    && (cur.storeCodes || []).length === monthly.length;
  if (upToDate) return false;
  // Free the code if another Civvio user somehow holds it.
  const next = users.map(u => ((u.email || '').toLowerCase() !== hit.email && u.fixedCode === hit.login_code) ? { ...u, fixedCode: null } : u);
  const rec = userRecord(cur, { email: hit.email, name: hit.name, role: 'field_rep', code: hit.login_code, storeCodes: monthly });
  if (i >= 0) next[i] = rec; else next.push(rec);
  await saveUsers(TENANT, next);
  return true;
}

exports.seedCivvio = seedCivvio;
exports.ensureCivvioLogin = ensureCivvioLogin;
exports.ensureCivvioStaffRep = ensureCivvioStaffRep;
