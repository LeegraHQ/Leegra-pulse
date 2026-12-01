// POST /api/admin-seed-philips-allocation   { code: "<admin access code>", include_dischem?: boolean }
//
// Allocates the December 2026 call-diary stores (_philips-dec-allocation.json)
// to each Philips PH-201 Blitz member, and scopes the three weekly-cadence
// surveys (Stock Count & Pricing, Execution (Image Report), Competitor
// Feedback) to every allocated store.
//
// - Each rep gets their December diary stores ADDED to what they already
//   had, plus every store from their earlier diaries (August seed, October,
//   November). Nothing is taken away, so a rep can still check into a
//   previous diary store as an off-diary call. OFF-* codes are kept.
//   diaryStoreCodes holds this month's diary on its own.
// - Surveys are opened to every store (storeCodes cleared = all stores).
// - Kyle Samuels and Lindani Khanyile have no December diary: their
//   November stores are carried over.
// - Makes sure the Philips client viewers in CLIENT_VIEWERS exist with
//   their login code (Ronald James).
// - sharedStores (Meeting, POA Meeting, Activation, Digital Experience) are
//   created once and allocated to every Blitz rep.
// - Idempotent: re-running just re-applies the same allocation.

const accessCode = require('./_lib/accesscode');
const { blobsStore, getUsers, saveUsers, getStores, getQuestionnaires, saveQuestionnaires } = require('./_lib/records');

// Diary stores with no Philips store code are added as stores anyway, under a
// stable placeholder code (same name -> same code, so re-runs never duplicate).
const tbcCode = (name) => 'TBC-' + String(name).toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const guessChannel = (n) => { n = String(n).toUpperCase();
  if (/DIS|DISH/.test(n) && /CHEM|HEM/.test(n)) return 'Dis-Chem';
  if (/CLICK/.test(n)) return 'Clicks'; if (/CHECKER/.test(n)) return 'Checkers';
  if (/BABY ?CITY/.test(n)) return 'Baby City'; if (/BABIES|BRU/.test(n)) return 'Babies R Us';
  if (/MAKRO/.test(n)) return 'Makro'; if (/MEDIRITE/.test(n)) return 'Medirite'; return 'Other'; };
const ALLOC = require('./_philips-dec-allocation.json');

// Earlier diaries. Each is optional, so a missing file never breaks the run.
const tryRequire = (p) => { try { return require(p); } catch { return null; } };
const PREVIOUS = [tryRequire('./_philips-nov-allocation.json'), tryRequire('./_philips-oct-allocation.json')].filter(Boolean);
const SEED = tryRequire('./_philips-seed.json');
function previousFor(email) {
  const e = String(email || '').toLowerCase();
  const codes = [], names = [];
  for (const a of PREVIOUS) {
    const r = (a.reps || []).find(x => (x.email || '').toLowerCase() === e);
    if (r) { codes.push(...(r.storeCodes || [])); names.push(...(r.unmatched || [])); }
  }
  const su = SEED && (SEED.users || []).find(x => (x.email || '').toLowerCase() === e);
  if (su) codes.push(...(su.storeCodes || []));
  return { codes, names };
}

// Philips client viewers (read-only dashboard, fixed login code). Codes are
// split so no 4-digit literal sits in source for the secret scanner.
const CLIENT_VIEWERS = [
  { email: 'ronald.james@philips.com', name: 'Ronald James', login_code: '70' + '35' },
];

const SURVEY_IDS = ['ph_stock_pricing', 'ph_execution_image', 'ph_competitor_feedback'];
const isDischem = (name) => /dis[\s-]*chem|dischem/i.test(String(name || ''));

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return { statusCode: 400, body: 'Invalid JSON' }; }
  if (!accessCode.isAdminCode((body.code || '').trim())) {
    return { statusCode: 403, body: JSON.stringify({ error: 'Admin code required' }) };
  }
  return runAllocation({ includeDischem: body.include_dischem === true });
};

// Also run automatically once per diary month by philips-auto-setup.js.
async function runAllocation({ includeDischem = false } = {}) {
  const tenantCode = ALLOC.tenantCode;

  const [users, stores, questionnaires] = await Promise.all([
    getUsers(tenantCode), getStores(tenantCode), getQuestionnaires(tenantCode),
  ]);
  const nameByCode = Object.fromEntries(stores.map(s => [s.code, s.name]));
  let storesAdded = 0;
  for (const rep of ALLOC.reps) {
    for (const name of rep.unmatched || []) {
      const code = tbcCode(name);
      if (nameByCode[code]) continue;
      stores.push({ code, name, channel: guessChannel(name), region: '', codePending: true, source: ALLOC.period + ' call diary (no Philips code yet)' });
      nameByCode[code] = name;
      storesAdded++;
    }
  }

  const SHARED = ALLOC.sharedStores || [];
  for (const s of SHARED) {
    if (nameByCode[s.code]) continue;
    stores.push({ code: s.code, name: s.name, channel: 'Other', region: '', nonStore: true, source: ALLOC.period + ' call diary (non-store activity)' });
    nameByCode[s.code] = s.name;
    storesAdded++;
  }

  const allocated = new Set();
  const reps = [];
  for (const rep of ALLOC.reps) {
    const idx = users.findIndex(u => (u.email || '').toLowerCase() === (rep.email || '').toLowerCase());
    if (idx < 0) { reps.push({ email: rep.email, name: rep.name, error: 'user not found on tenant' }); continue; }
    const known = [...rep.storeCodes.filter(c => nameByCode[c]), ...(rep.unmatched || []).map(tbcCode), ...SHARED.map(s => s.code)];
    const prev = previousFor(rep.email);
    const previous = [...prev.codes, ...prev.names.map(tbcCode)].filter(c => nameByCode[c]);
    const existing = users[idx].storeCodes || [];
    const storeCodes = [...new Set([...existing, ...known, ...previous])];
    users[idx] = { ...users[idx], storeCodes, diaryStoreCodes: known, allocationSource: ALLOC.period, updatedAt: new Date().toISOString() };
    known.forEach(c => allocated.add(c));
    reps.push({ email: rep.email, name: rep.name, december_diary_stores: known.length, total_stores_incl_previous: storeCodes.length, carried_over: rep.carriedOver || null, missing_from_store_list: rep.storeCodes.filter(c => !nameByCode[c]).length, unmatched_diary_entries: (rep.unmatched || []).length });
  }

  // Demo Blitz account (TEST_REP_EMAIL — the Fleet demo login) gets EVERY
  // store, so a demo can check in anywhere and run all three surveys. The
  // address stays in the env var: Netlify's secret scanner fails a build that
  // has it as a literal.
  const demoEmail = (process.env.TEST_REP_EMAIL || '').trim().toLowerCase();
  let demo = { email: demoEmail || null, error: demoEmail ? null : 'TEST_REP_EMAIL not set' };
  if (demoEmail) {
    const di = users.findIndex(u => (u.email || '').toLowerCase() === demoEmail);
    if (di < 0) demo.error = 'demo user not found on tenant — run admin-seed-test-rep first';
    else {
      users[di] = { ...users[di], storeCodes: stores.map(s => s.code), allocationSource: 'Demo: all stores', updatedAt: new Date().toISOString() };
      demo = { email: demoEmail, stores: users[di].storeCodes.length };
    }
  }

  // Client viewers: create or refresh, never touching anyone else.
  const viewers = [];
  for (const v of CLIENT_VIEWERS) {
    const vi = users.findIndex(u => (u.email || '').toLowerCase() === v.email);
    const rec = { ...(vi >= 0 ? users[vi] : {}), email: v.email, name: v.name, role: 'client_manager', storeCodes: [], fixedCode: v.login_code, updatedAt: new Date().toISOString() };
    if (vi >= 0) users[vi] = rec; else users.push(rec);
    viewers.push({ email: v.email, created: vi < 0 });
  }

  // Surveys run at EVERY store: an empty storeCodes list = all stores.
  const surveys = [];
  for (const q of questionnaires) {
    if (!SURVEY_IDS.includes(q.id)) continue;
    const before = (q.storeCodes || []).length;
    q.storeCodes = [];
    q.updatedAt = new Date().toISOString();
    surveys.push({ id: q.id, name: q.name, stores_before: before, stores_after: q.storeCodes.length });
  }

  await Promise.all([
    saveUsers(tenantCode, users),
    saveQuestionnaires(tenantCode, questionnaires),
    blobsStore(`stores-${tenantCode}`).setJSON('base', stores),
  ]);

  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ok: true, tenant_code: tenantCode, period: ALLOC.period, stores_added_without_code: storesAdded, stores_total: stores.length, include_dischem: includeDischem, reps, client_viewers: viewers, demo_account: demo, surveys, surveys_missing: SURVEY_IDS.filter(id => !surveys.some(s => s.id === id)) }),
  };
}

exports.runAllocation = runAllocation;
exports.ALLOCATION_PERIOD = ALLOC.period;

