// POST /api/auth-login
//   { access_code }                  → monthly-code sign-in (read-only client viewer)
//   { email, code, tenant_code? }    → the normal email + OTP / fixed-code sign-in
//
// The client never says which company or role it's logging into — the
// email is resolved server-side (see _lib/identity.js) first, then the
// submitted code is checked against whichever credential applies to that
// person:
//   - Leegra staff / super-admin: always the emailed OTP (auth-request-code.js).
//   - A tenant user (field_rep/client_manager/client_admin) with a fixedCode
//     set on their record (see admin-users-assign.js's reset_code action):
//     that persistent code, instead of the emailed OTP. This exists for
//     people who reliably don't receive the OTP email — Leegra sets a fixed
//     code for them once and relays it out of band (phone/WhatsApp); it
//     never expires on its own and only changes when explicitly reset.
//   - Everyone else: the emailed one-time code, as before.
// One more exception: TEST_REP_EMAIL, which logs in with a fixed
// TEST_REP_PERMANENT_CODE (see below), and which admin-users-assign can
// attach to every tenant for demos — for that one account only, identity
// resolves to 'multi_tenant_user' and this returns
// { needsTenantChoice: true, tenants: [...] } until the caller resubmits
// with tenant_code set to one of them (that path stays OTP/fixed-test-code
// only — a multi-tenant login doesn't have a single user record to hold a
// fixedCode until a tenant is chosen).

const { TIER_TO_ROLE, CODE_HOLDERS, findTenantByCode } = require('./_data');
const jwt = require('./_lib/jwt');
const accessCode = require('./_lib/accesscode');
const { resolveIdentityByEmail } = require('./_lib/identity');
const { getOtp, clearOtp, getStores, getAllVisits, computeDashboard, getTenantSettings, recordUserLogin } = require('./_lib/records');
const { ensureCivvioLogin, ensureCivvioStaffRep } = require('./admin-seed-civvio');

exports.handler = async (event) => {
  try {
    return await handle(event);
  } catch (err) {
    console.error('auth-login failed', err && err.stack);
    return { statusCode: 500, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Sign-in error: ' + (err && err.message) }) };
  }
};

async function handle(event) {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return { statusCode: 400, body: 'Invalid JSON' }; }

  // --- Monthly access code: a code on its own, no email. -------------------
  // Checked before anything else so it never touches the OTP path.
  const suppliedAccessCode = (body.access_code || '').trim();
  if (suppliedAccessCode && !body.email) {
    // verify() is identity-blind (one shared code), so the holder is chosen by
    // WHICH code was typed: the admin code -> the Leegra staff entry, the
    // shared code -> the read-only client viewer.
    const wantsAdmin = accessCode.isAdminCode(suppliedAccessCode);
    const holder = wantsAdmin
      ? CODE_HOLDERS.find(h => h.role === 'leegra_super_admin')
      : CODE_HOLDERS.find(h => !h.role.startsWith('leegra_') && accessCode.verify(h.tenantCode, suppliedAccessCode));
    // A staff-code sign-in reads every client, so it carries no tenant scope.
    if (!holder) {
      return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'That code is not valid this month.' }) };
    }
    const tenant = findTenantByCode(holder.tenantCode);
    const isLeegraStaff = holder.role.startsWith('leegra_');
    // Staff get an unscoped token (every tenant); a client viewer is pinned
    // to their one tenant and is read-only.
    const claims = isLeegraStaff
      ? { role: holder.role, email: holder.email }
      : { role: holder.role, tenantId: tenant.id, tenantCode: tenant.code, email: holder.email };
    const token = jwt.sign(claims);
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token, role: holder.role, viewerName: holder.name,
        readOnly: !isLeegraStaff || holder.role === 'leegra_report_only',
        client: { code: tenant.code, name: tenant.name, logo: tenant.logoUrl },
      }),
    };
  }

  // Common typos of the leegrapulse domain (e.g. "leegrpulse") still sign in.
  const normalizedEmail = (body.email || '').trim().toLowerCase().replace(/\s+/g, '')
    .replace(/@le+gr?a?pulse\.co\.za$/, '@leegrapulse.co.za');
  const submittedCode = (body.code || '').trim();
  const tenantCodeChoice = (body.tenant_code || '').trim().toUpperCase();
  if (!normalizedEmail || !submittedCode) {
    return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Invalid or expired code' }) };
  }

  // One test/demo account (set via env, not hardcoded) can use a fixed code
  // instead of an emailed one-time code, so it doesn't need email access
  // during live demos.
  // A code holder can sign in through the app's normal email box too: their
  // email plus the current access code, no OTP. Same code as the Civvio
  // report page, so Alys has one code for both.
  const holder = CODE_HOLDERS.find(h => h.email.toLowerCase() === normalizedEmail);
  // Staff need the admin code; a client viewer needs the shared one.
  const isHolderCodeLogin = !!holder && (holder.role.startsWith('leegra_')
    ? accessCode.isAdminCode(submittedCode)
    : accessCode.verify(holder.tenantCode, submittedCode));

  // A Leegra staff code holder who types the SHARED access code (not the admin
  // code) is signed in as their OWN field-rep record, if they have one. That is
  // how Chris tests the rep app with his own email: admin code -> the
  // dashboards, shared code -> the rep app. Without a rep record on a tenant
  // the sign-in is refused exactly as before — this widens nothing on its own.
  const isStaffSharedCodeLogin = !!holder
    && holder.role.startsWith('leegra_')
    && !accessCode.isAdminCode(submittedCode)
    && accessCode.verify(holder.tenantCode, submittedCode);

  const isTestRepLogin = process.env.TEST_REP_EMAIL
    && process.env.TEST_REP_PERMANENT_CODE
    && normalizedEmail === process.env.TEST_REP_EMAIL.trim().toLowerCase()
    && submittedCode === process.env.TEST_REP_PERMANENT_CODE;

  // DMQ / Civvio: the built-in rep and dashboard logins set themselves up on
  // first sign-in (stores, questionnaire, user record), so a skipped or failed
  // /setup-civvio.html run never shows "Invalid or expired code".
  try {
    await ensureCivvioLogin(normalizedEmail, submittedCode);
  } catch (err) {
    console.error('civvio auto-setup failed', err && err.stack);
  }
  try {
    await ensureCivvioStaffRep(normalizedEmail, submittedCode);
  } catch (err) {
    console.error('civvio staff rep setup failed', err && err.stack);
  }

  let identity = await resolveIdentityByEmail(normalizedEmail);

  // Staff email + that person's own personal rep code (e.g. Chris's DMQ code):
  // sign in as their field-rep record on the client that code belongs to.
  // The admin code is never treated as a rep code, so it still opens the
  // dashboards exactly as before.
  if (!isStaffSharedCodeLogin && identity && (identity.kind === 'super_admin' || identity.kind === 'staff')
      && !accessCode.isAdminCode(submittedCode)) {
    const asRep = await resolveIdentityByEmail(normalizedEmail, { preferTenantUser: true });
    const repMatches = !asRep ? []
      : asRep.kind === 'tenant_user' ? [{ tenant: asRep.tenant, userRecord: asRep.userRecord }]
      : asRep.kind === 'multi_tenant_user' ? asRep.matches : [];
    const byCode = repMatches.filter(m => (m.userRecord.role || 'field_rep') === 'field_rep'
      && m.userRecord.fixedCode && m.userRecord.fixedCode === submittedCode);
    if (byCode.length === 1) {
      identity = { kind: 'tenant_user', tenant: byCode[0].tenant, userRecord: byCode[0].userRecord };
    }
  }

  // Shared code + a staff email: swap in that person's field-rep record so the
  // app opens the rep screens. Refused outright if they don't have one, rather
  // than falling through to their staff rights.
  if (isStaffSharedCodeLogin) {
    const asRep = await resolveIdentityByEmail(normalizedEmail, { preferTenantUser: true });
    const repMatches = !asRep ? []
      : asRep.kind === 'tenant_user' ? [{ tenant: asRep.tenant, userRecord: asRep.userRecord }]
      : asRep.kind === 'multi_tenant_user' ? asRep.matches : [];
    const reps = repMatches.filter(m => (m.userRecord.role || 'field_rep') === 'field_rep');
    if (!reps.length) {
      return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'That code is not valid for this account.' }) };
    }
    identity = reps.length === 1
      ? { kind: 'tenant_user', tenant: reps[0].tenant, userRecord: reps[0].userRecord }
      : { kind: 'multi_tenant_user', matches: reps };
  }

  // A code holder doesn't need a user record on the tenant — the holder entry
  // in _data.js is the record.
  if (!identity && isHolderCodeLogin) {
    identity = {
      kind: 'tenant_user',
      tenant: findTenantByCode(holder.tenantCode),
      userRecord: { role: holder.role, storeCodes: [], fixedCode: null },
    };
  }

  if (!identity) {
    return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Invalid or expired code' }) };
  }

  // An account on several clients (Fleet demo, Chris as a rep): resolve the
  // client BEFORE checking codes, so each client's own fixed code works and an
  // emailed OTP isn't used up by the "choose a client" step.
  if (identity.kind === 'multi_tenant_user') {
    let chosen = tenantCodeChoice ? identity.matches.find(m => m.tenant.code === tenantCodeChoice) : null;
    if (tenantCodeChoice && !chosen) {
      return { statusCode: 400, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Not assigned to that client' }) };
    }
    if (!chosen) {
      const byCode = identity.matches.filter(m => m.userRecord.fixedCode && m.userRecord.fixedCode === submittedCode);
      if (byCode.length === 1) chosen = byCode[0];
    }
    if (!chosen) {
      const otp = (isTestRepLogin || isStaffSharedCodeLogin || isHolderCodeLogin) ? null : await getOtp(normalizedEmail);
      const otpOk = otp && otp.code === submittedCode && Date.now() <= otp.expiresAt;
      const fixedMatches = identity.matches.filter(m => m.userRecord.fixedCode && m.userRecord.fixedCode === submittedCode);
      if (!isTestRepLogin && !isStaffSharedCodeLogin && !isHolderCodeLogin && !otpOk && !fixedMatches.length) {
        return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Invalid or expired code' }) };
      }
      const list = fixedMatches.length ? fixedMatches : identity.matches;
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ needsTenantChoice: true, tenants: list.map(m => ({ code: m.tenant.code, name: m.tenant.name, logo: m.tenant.logoUrl })) }),
      };
    }
    identity = { kind: 'tenant_user', tenant: chosen.tenant, userRecord: chosen.userRecord };
  }

  // A tenant user's fixedCode (if set) is checked here, before falling back
  // to OTP — it's persistent, so unlike the OTP it's never cleared on use.
  const fixedCode = identity.kind === 'tenant_user' ? identity.userRecord.fixedCode : null;
  const isFixedCodeLogin = fixedCode && submittedCode === fixedCode;

  // Field reps sign in with their personal code only — never the emailed OTP.
  const isFieldRep = identity.kind === 'tenant_user' && (identity.userRecord.role || 'field_rep') === 'field_rep';
  if (isFieldRep && !isTestRepLogin && !isFixedCodeLogin && !isStaffSharedCodeLogin) {
    const error = fixedCode
      ? 'That is not your personal code. Check the code Leegra sent you.'
      : 'No personal code set for this account yet. Ask Leegra for your code.';
    return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error }) };
  }

  if (!isTestRepLogin && !isFixedCodeLogin && !isHolderCodeLogin && !isStaffSharedCodeLogin) {
    const otp = await getOtp(normalizedEmail);
    if (!otp || otp.code !== submittedCode || Date.now() > otp.expiresAt) {
      return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Invalid or expired code' }) };
    }
    await clearOtp(normalizedEmail); // one-time use
  }

  if (isHolderCodeLogin && holder.role.startsWith('leegra_')) {
    const token = jwt.sign({ role: holder.role, email: normalizedEmail });
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, role: holder.role, email: normalizedEmail }) };
  }

  if (identity.kind === 'super_admin') {
    const token = jwt.sign({ role: 'leegra_super_admin', email: normalizedEmail });
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, role: 'leegra_super_admin', email: normalizedEmail }) };
  }

  if (identity.kind === 'staff') {
    const role = TIER_TO_ROLE[identity.staffRecord.tier] || 'leegra_report_only';
    const scopedTenantCode = identity.staffRecord.scopedTenantCode || null;
    const token = jwt.sign({ role, email: normalizedEmail, scopedTenantCode });
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, role, email: normalizedEmail, scopedTenantCode }) };
  }

  if (identity.kind === 'multi_tenant_user') {
    if (!tenantCodeChoice) {
      return {
        statusCode: 200,
        body: JSON.stringify({
          needsTenantChoice: true,
          tenants: identity.matches.map(m => ({ code: m.tenant.code, name: m.tenant.name, logo: m.tenant.logoUrl })),
        }),
      };
    }
    const chosen = identity.matches.find(m => m.tenant.code === tenantCodeChoice);
    if (!chosen) {
      return { statusCode: 400, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Not assigned to that client' }) };
    }
    identity.tenant = chosen.tenant;
    identity.userRecord = chosen.userRecord;
  }

  const { tenant, userRecord } = identity;
  const role = userRecord.role || 'field_rep';
  const storeCodes = userRecord.storeCodes || [];

  // Visits only colour the store list (last visit / status), so a slow read
  // must not block sign-in: after 6s the rep gets in with plain store rows.
  const visitsOrEmpty = Promise.race([
    getAllVisits(tenant.code),
    new Promise(resolve => setTimeout(() => resolve([]), 6000)),
  ]).catch(() => []);
  const [stores, visits, settings] = await Promise.all([
    getStores(tenant.code),
    visitsOrEmpty,
    getTenantSettings(tenant.code).catch(() => ({})),
    recordUserLogin(tenant.code, normalizedEmail).catch(() => null),
  ]);
  const dashboard = computeDashboard(stores, visits);
  const visibleStores = role === 'field_rep'
    ? dashboard.stores.filter(s => storeCodes.includes(s.code))
    : dashboard.stores;

  const token = jwt.sign({ role, tenantId: tenant.id, tenantCode: tenant.code, email: normalizedEmail, storeCodes });

  return {
    statusCode: 200,
    body: JSON.stringify({
      token,
      role,
      client: {
        code: tenant.code,
        name: tenant.name,
        logo: tenant.logoUrl,
        staffName: normalizedEmail.split('@')[0],
        staffDisplayName: userRecord.name || null,
        staffEmail: normalizedEmail,
        repStoreCount: visibleStores.length,
        compliance: dashboard.compliance,
        completedPlanned: dashboard.completedPlanned,
        storesCovered: dashboard.storesCovered,
        oosIssues: dashboard.oosIssues,
        stores: visibleStores,
        leaderboard: dashboard.leaderboard,
        learningEnabled: settings.learningEnabled !== false,
      },
    }),
  };
};
