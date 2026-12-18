// POST /api/philips-auto-setup
//
// Philips PH-201 only. Called by the Philips report page when it loads, so the
// latest Philips data goes live with the deploy and nobody has to run a setup
// page. Each step runs ONCE and leaves a marker; later calls just report that
// it is done. Every step only writes data bundled in this deploy, and each is
// safe to repeat, so no code is needed to call it.
//
//   1. December 2026 diary allocation + Ronald's login
//      (runAllocation in admin-seed-philips-allocation.js).
//   2. WhatsApp-group visits as check-ins for their stores (one fixed batch in
//      visits-history-PH-201; stores with no Philips code added as TBC-).
//      Photos need no step: /api/wa-photo serves them from the deploy.

const { blobsStore, getStores } = require('./_lib/records');
const { runAllocation, ALLOCATION_PERIOD } = require('./admin-seed-philips-allocation');
const WA = require('./_philips-whatsapp-checkins.json');

const TENANT = 'PH-201';
const WA_BATCH = 'whatsapp-group-2026';
const tbcCode = (name) => 'TBC-' + String(name).toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const json = (statusCode, obj) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(obj) });

async function loadWhatsappVisits() {
  const stores = await getStores(TENANT);
  const known = new Set(stores.map(s => s.code));
  let added = 0;
  const visits = WA.visits.map(v => {
    let code = v.store_code;
    if (!code) {
      code = tbcCode(v.store_name);
      if (!known.has(code)) {
        stores.push({ code, name: v.store_name, channel: v.channel || 'Other', region: v.region || '', codePending: true, source: 'WhatsApp group visit (no Philips code yet)' });
        known.add(code); added++;
      }
    }
    return { store_code: code, rep_email: v.rep_email, checkin_at: v.checkin_at, checkout_at: v.checkout_at, source: 'whatsapp', photos: v.photos };
  });
  if (added) await blobsStore(`stores-${TENANT}`).setJSON('base', stores);
  await blobsStore(`visits-history-${TENANT}`).setJSON(WA_BATCH, visits);
  return { visits_loaded: visits.length, stores_added_without_code: added };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };
  const meta = blobsStore(`auto-setup-${TENANT}`);
  const out = {};
  try {
    const ALLOC_VERSION = (() => { try { return require('./_philips-dec-allocation.json').version || ''; } catch { return ''; } })();
    const allocKey = 'allocation-' + ALLOCATION_PERIOD.replace(/\s+/g, '-') + (ALLOC_VERSION ? '-' + ALLOC_VERSION : '');
    if (!(await meta.get(allocKey, { type: 'json' }))) {
      const r = await runAllocation({});
      if (r.statusCode !== 200) throw new Error('allocation failed');
      await meta.setJSON(allocKey, { at: new Date().toISOString() });
      out.allocation = 'done now';
    } else out.allocation = 'already done';

    const waKey = WA_BATCH + '-' + (WA.version || '1');
    if (!(await meta.get(waKey, { type: 'json' }))) {
      out.whatsapp = await loadWhatsappVisits();
      await meta.setJSON(waKey, { at: new Date().toISOString(), ...out.whatsapp });
    } else out.whatsapp = 'already done';
    return json(200, { ok: true, ...out });
  } catch (e) {
    console.error('philips-auto-setup failed', e && e.stack);
    return json(500, { ok: false, error: String(e && e.message || e), ...out });
  }
};
