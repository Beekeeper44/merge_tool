// Merge — send queued merges to the Arena admin API.
// OFF until configured: each level needs MERGE_<LEVEL>_URL (see README / .env.example).
// Only super admins (SUPER_ADMIN_PIN) can call it. The admin token never leaves the server.
const LEVELS = ['sets', 'inserts', 'players', 'parallels'];
const db = require('./db');
const A = require('./_auth');

// ---- Admin sign-in: same as ORDER-BOT / TAG-BOT / ev-bot ----
// A SuperTokens session is made for ADMIN_SESSION_USER_ID and sent to admin-api as the sAccessToken cookie.
// Env: SUPERTOKENS_CONNECTION_URI, SUPERTOKENS_API_KEY (shared vars), ADMIN_SESSION_USER_ID (default: Alan Bailey)
const envv = (k, d = '') => String(process.env[k] || d).trim().replace(/^["']|["']$/g, '');
const SESSION_USER = () => envv('ADMIN_SESSION_USER_ID', '2290bf05-5cae-4a26-89a8-1c1360166c7f');
// Admin sessions live in the "arena-admin" tenant (same fix as ev-bot); admin refuses sessions from any other tenant
// (403 "invalid claim … arena-admin-tenant"). Override with ADMIN_SESSION_TENANT_ID.
const TENANT = () => envv('ADMIN_SESSION_TENANT_ID', 'arena-admin');
let stCache = null;
let staticAuthBad = false;   // set once ADMIN_API_TOKEN/COOKIE is rejected — SuperTokens is used from then on
function stReady() { return !!(envv('SUPERTOKENS_CONNECTION_URI') && envv('SUPERTOKENS_API_KEY') && SESSION_USER()); }
let stInflight = null;
function stToken(force) {
  if (!force && stCache && stCache.exp - Date.now() > 60000) return Promise.resolve(stCache.token);
  if (!stInflight) stInflight = (async () => {
    if (!force && db.enabled()) {   // another instance may already have a fresh session
      try {
        const q = await db.init();
        await q`CREATE TABLE IF NOT EXISTS kv (k text PRIMARY KEY, v text, exp bigint)`;
        const [row] = await q`SELECT v, exp FROM kv WHERE k = ${'st:' + TENANT() + ':' + SESSION_USER()}`;
        if (row && Number(row.exp) - Date.now() > 120000) { stCache = { token: row.v, exp: Number(row.exp) }; return row.v; }
      } catch { /* fall through to a new session */ }
    }
    const t = await stNew();
    if (db.enabled()) {
      try { const q = await db.init(); await q`INSERT INTO kv (k, v, exp) VALUES (${'st:' + TENANT() + ':' + SESSION_USER()}, ${t}, ${stCache.exp}) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, exp = EXCLUDED.exp`; } catch {}
    }
    return t;
  })().finally(() => { stInflight = null; });
  return stInflight;
}
// The claims admin's own SuperTokens SDK puts in a session (same as ORDER CHECK / ev-bot):
// the user's roles + permissions, and "MFA done" when ADMIN_SESSION_MFA_DONE=true. Admin answers 403 without them.
async function sessionClaims(uri, headers) {
  const now = Date.now(), out = {};
  const tenant = TENANT();
  if (envv('SUPERTOKENS_USER_ROLES', 'true').toLowerCase() === 'true') {
    try {
      const q = encodeURIComponent(SESSION_USER());
      let r = await fetch(`${uri}/${tenant}/recipe/user/roles?userId=${q}`, { headers });
      if (r.status === 404) r = await fetch(`${uri}/recipe/user/roles?userId=${q}`, { headers });
      const roles = (await r.json().catch(() => ({}))).roles || [];
      const perms = new Set();
      for (const role of roles) {
        const pr = await fetch(`${uri}/recipe/role/permissions?role=${encodeURIComponent(role)}`, { headers }).then((x) => x.json()).catch(() => ({}));
        (pr.permissions || []).forEach((p) => perms.add(p));
      }
      if (roles.length) { out['st-role'] = { v: roles, t: now }; out['st-perm'] = { v: [...perms], t: now }; }
    } catch { /* no roles → plain session */ }
  }
  if (envv('ADMIN_SESSION_MFA_DONE', 'false').toLowerCase() === 'true') {
    const factors = envv('ADMIN_SESSION_MFA_FACTORS', 'emailpassword,thirdparty,totp,otp-email,otp-phone,link-email,link-phone').split(',').map((x) => x.trim()).filter(Boolean);
    out['st-mfa'] = { c: Object.fromEntries(factors.map((f) => [f, Math.floor(now / 1000) * 1000])), v: true };
  }
  return out;
}
// SuperTokens only routes tenant paths (/arena-admin/recipe/session) for CDI 3.0+; an older cdi-version header
// gets 404. Try the configured version first, then newer ones, and remember the one that works.
let stCdi = null;
const cdiList = () => [...new Set([stCdi, envv('SUPERTOKENS_CDI_VERSION'), '3.0', '4.0', '5.0', '2.21'].filter(Boolean))];
async function stNew() {
  const uri = envv('SUPERTOKENS_CONNECTION_URI').replace(/\/$/, '');
  const path = `${TENANT() === 'public' ? '' : '/' + TENANT()}/recipe/session`;
  const tried = [];
  let lastStatus = 0, lastBody = '';
  for (const cdi of cdiList()) {
    const core = { 'api-key': envv('SUPERTOKENS_API_KEY'), 'cdi-version': cdi };
    const claims = await sessionClaims(uri, { ...core, rid: 'userroles' });
    const r = await fetch(`${uri}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...core, rid: 'session' },
      body: JSON.stringify({ userId: SESSION_USER(), userDataInJWT: claims, userDataInDatabase: {}, enableAntiCsrf: false, useDynamicSigningKey: true }),
    });
    const txt = await r.text(); let j = {}; try { j = JSON.parse(txt); } catch {}
    const t = j && j.accessToken && j.accessToken.token;
    tried.push(`cdi ${cdi} → ${r.status}`);
    if (r.ok && t) {
      stCdi = cdi;
      stCache = { token: t, exp: Number(j.accessToken.expiry) || Date.now() + 30 * 60 * 1000 };
      return t;
    }
    lastStatus = r.status; lastBody = txt.replace(/\s+/g, ' ').slice(0, 120);
    if (r.status !== 404 && r.status !== 400) break;   // only a version/route problem is worth another try
  }
  let host = ''; try { host = new URL(uri).host; } catch { host = 'bad SUPERTOKENS_CONNECTION_URI'; }
  throw new Error(`Admin sign-in failed (SuperTokens HTTP ${lastStatus} at ${host}${path}; ${tried.join(', ')}${lastBody ? '; ' + lastBody : ''})`);
}
// Read-only connection check for the Category page (no secrets returned)
async function stDiag() {
  const uri = envv('SUPERTOKENS_CONNECTION_URI').replace(/\/$/, '');
  const out = { ready: stReady(), tenant: TENANT(), user: SESSION_USER(), host: '', checks: [] };
  try { out.host = new URL(uri).host + new URL(uri).pathname.replace(/\/$/, ''); } catch { out.host = 'invalid URI'; return out; }
  for (const cdi of cdiList()) {
    const h = { 'api-key': envv('SUPERTOKENS_API_KEY'), 'cdi-version': cdi };
    for (const pth of ['/hello', '/recipe/multitenancy/tenant/list/v2', '/recipe/multitenancy/tenant/list']) {
      try {
        const r = await fetch(uri + pth, { headers: h }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
        const tenants = j && Array.isArray(j.tenants) ? j.tenants.map((x) => x.tenantId || x.id).filter(Boolean) : undefined;
        out.checks.push({ cdi, path: pth, status: r.status, ...(tenants ? { tenants } : {}), ...(r.ok ? {} : { body: t.replace(/\s+/g, ' ').slice(0, 80) }) });
      } catch (e) { out.checks.push({ cdi, path: pth, error: String(e.message || e) }); }
    }
  }
  try { await stNew(); out.session = `ok (cdi ${stCdi})`; } catch (e) { out.session = String(e.message || e); }
  return out;
}
const ORDER = { sets: 0, inserts: 1, players: 2, parallels: 3 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Built-in for parallels + players — copied from admin's own Find Merge flow:
//   1. Merge click:   PATCH /parallels/<MAIN>   {"suggestedMergeId":"<DUPLICATE>"}
//   2. Confirm click: POST  /v2/parallels/merge {"mainId","duplicateId","startedAt","finishedAt"}
//   Result: duplicate gets status "archived", main keeps its ID.
const API = (process.env.ADMIN_API_BASE || 'https://admin-api.arenaclub.com').replace(/\/+$/, '');
const BUILT_IN = {
  parallels: [
    { url: `${API}/parallels/{intoId}`, method: 'PATCH', body: '{"suggestedMergeId":"{fromId}"}' },
    { url: `${API}/v2/parallels/merge`, method: 'POST', body: '{"mainId":"{intoId}","duplicateId":"{fromId}","startedAt":"{startedAt}","finishedAt":"{finishedAt}"}' },
  ],
  // Sets — admin Find Merge ?set= : one call, same body. URL confirmed from admin (200 OK); override with MERGE_SETS_URL.
  sets: [
    { url: `${API}/v2/sets/merge`, method: 'POST', body: '{"mainId":"{intoId}","duplicateId":"{fromId}","startedAt":"{startedAt}","finishedAt":"{finishedAt}"}' },
  ],
  // Inserts (subsets) — admin Find Merge ?subset= : one call, same body as players.
  // URL confirmed from admin (200 OK); override with MERGE_INSERTS_URL if admin uses another path.
  inserts: [
    { url: `${API}/v2/subsets/merge`, method: 'POST', body: '{"mainId":"{intoId}","duplicateId":"{fromId}","startedAt":"{startedAt}","finishedAt":"{finishedAt}"}' },
  ],
  // Players (card types) — admin Find Merge ?cardType= : one call, POST /v2/card-types/merge (200, empty body)
  players: [
    { url: `${API}/v2/card-types/merge`, method: 'POST', body: '{"mainId":"{intoId}","duplicateId":"{fromId}","startedAt":"{startedAt}","finishedAt":"{finishedAt}"}' },
  ],
};
// Read-only lookups used by DRY RUN to check both IDs in admin (GET, nothing changes)
const READ = { parallels: `${API}/parallels/{id}`, sets: `${API}/sets/{id}`, players: `${API}/card_types/{id}` };   // pre-merge checks (GET paths confirmed from admin's edit pages)
// Reads used only to confirm a merge after admin times out (paths confirmed from admin's own edit pages)
const VERIFY = { parallels: `${API}/parallels/{id}`, sets: `${API}/sets/{id}`, players: `${API}/card_types/{id}` };
const TIMEOUT = new Set([502, 503, 504, 520, 522, 524]);
// Admin errors come back as HTML pages — keep only readable text
const plain = (t) => String(t || '').replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
// Env override per level: MERGE_<LEVEL>_URL/_METHOD/_BODY (step 1) and _URL2/_METHOD2/_BODY2 (step 2)
function steps(level) {
  const K = level.toUpperCase();
  const env = [];
  for (const n of ['', '2', '3']) {
    const url = process.env[`MERGE_${K}_URL${n}`];
    if (!url) continue;
    env.push({ url, method: (process.env[`MERGE_${K}_METHOD${n}`] || 'POST').toUpperCase(), body: process.env[`MERGE_${K}_BODY${n}`] ?? '{"mainId":"{intoId}","duplicateId":"{fromId}"}' });
  }
  return env.length ? env : (BUILT_IN[level] || null);
}
const fill = (t, x) => String(t).replace(/\{fromId\}/g, x.fromId).replace(/\{intoId\}/g, x.intoId)
  .replace(/\{startedAt\}/g, x.startedAt || new Date().toISOString()).replace(/\{finishedAt\}/g, new Date().toISOString());

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') {
    return res.status(200).json({ configured: Object.fromEntries(LEVELS.map((l) => [l, !!steps(l)])), auth: !!(process.env.ADMIN_API_TOKEN || process.env.ADMIN_API_COOKIE || stReady()), via: stReady() ? 'supertokens' : process.env.ADMIN_API_TOKEN ? 'token' : process.env.ADMIN_API_COOKIE ? 'cookie' : 'none' });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }

  const me = await A.requireUser(req, res); if (!me) return;
  const pin = process.env.SUPER_ADMIN_PIN;
  const pinOk = !!pin && String(body.pin || '') === pin;
  if (me.role !== 'admin' && !pinOk) return res.status(403).json({ error: 'Admins only (or super admin PIN)' });
  const runBy = me.open ? null : me.email;

  if (body.warm) {   // opened Confirm Merge: sign in to admin now so MERGE is quick
    try { if (stReady() && !process.env.ADMIN_API_TOKEN && !process.env.ADMIN_API_COOKIE) await stToken(false); return res.status(200).json({ warm: true }); }
    catch (e) { return res.status(200).json({ warm: false, error: String(e.message || e) }); }
  }
  const items = (Array.isArray(body.items) ? body.items : [])
    .filter((x) => x && LEVELS.includes(x.type))
    .sort((a, b) => ORDER[a.type] - ORDER[b.type] || (a.order || 0) - (b.order || 0));
  if (!items.length) return res.status(400).json({ error: 'Nothing to run' });

  const token = process.env.ADMIN_API_TOKEN;
  const authHeader = process.env.ADMIN_API_AUTH_HEADER || 'Authorization';
  const authPrefix = process.env.ADMIN_API_AUTH_PREFIX ?? 'Bearer ';
  const results = [];
  const cookie = process.env.ADMIN_API_COOKIE;
  // A stale ADMIN_API_TOKEN / ADMIN_API_COOKIE falls back to the SuperTokens sign-in automatically.
  let useST = (!token && !cookie && stReady()) || (staticAuthBad && stReady());
  const haveAuth = !!(token || cookie || stReady());
  async function headers(force) {
    if (useST) return { 'Content-Type': 'application/json', cookie: `sAccessToken=${await stToken(force)}`, 'st-auth-mode': 'cookie', rid: 'anti-csrf', origin: 'https://admin.arenaclub.com' };
    return { 'Content-Type': 'application/json', ...(token ? { [authHeader]: authPrefix + token, 'st-auth-mode': 'header', rid: 'session' } : {}), ...(cookie ? { Cookie: cookie } : {}) };
  }
  // one retry with a fresh session on 401
  async function adminCall(url, opts) {
    let r = await fetch(url, { ...opts, headers: await headers(false) });
    if ((r.status === 401 || r.status === 403) && !useST && stReady()) {   // token/cookie expired → use SuperTokens
      staticAuthBad = true; useST = true;
      r = await fetch(url, { ...opts, headers: await headers(true) });
    } else if ((r.status === 401 || r.status === 403) && useST) r = await fetch(url, { ...opts, headers: await headers(true) });   // fresh session
    return r;
  }
  const why = async (r) => {   // readable reason for a 401/403
    let t = ''; try { t = (await r.clone().text()).slice(0, 300); } catch {}
    if (/cloudflare|cf-ray|attention required|just a moment/i.test(t)) return `blocked by Cloudflare before reaching admin (HTTP ${r.status})`;
    const via = useST ? `SuperTokens session for user ${process.env.ADMIN_SESSION_USER_ID ? 'ADMIN_SESSION_USER_ID' : 'default (Alan)'}` : token ? 'ADMIN_API_TOKEN' : 'ADMIN_API_COOKIE';
    const hint = /arena-admin-tenant/.test(t) ? ` → session is in tenant "${TENANT()}"; admin's tenant is arena-admin: set ADMIN_SESSION_TENANT_ID=arena-admin (or remove it) and redeploy` : '';
    return `admin login rejected (HTTP ${r.status}) via ${via}${t ? ` — ${t.replace(/\s+/g, ' ').slice(0, 160)}` : ''}${hint}`;
  };
  async function lookup(type, id) {
    if (!READ[type]) return { note: 'no read check for this level yet' };
    if (!haveAuth) return { note: 'no admin login set — cannot check' };
    try {
      const r = await adminCall(READ[type].replace('{id}', id), { method: 'GET' });
      if (r.status === 401 || r.status === 403) return { error: await why(r) };
      if (r.status === 404) return { error: 'not found in admin' };
      if (!r.ok) return { error: `HTTP ${r.status}` };
      const d = await r.json();
      const o = d && d.data && !d.id ? d.data : d;
      const into = o.mergerId || o.mergedIntoId || o.mergedToId || o.mergeIntoId || (o.mergedInto && o.mergedInto.id) || (o.merger && o.merger.id) || null;
      return { name: o.name || o.playerName, total: o.total, status: o.status, mergerId: into, suggestedMergeId: o.suggestedMergeId };
    } catch (e) { return { error: String(e) }; }
  }

  for (const x of items) {
    const st = steps(x.type);
    const r = { qid: x.qid, type: x.type, fromId: x.fromId, intoId: x.intoId };
    if (!st) { results.push({ ...r, ok: false, error: `Not set up yet for ${x.type}: add MERGE_${x.type.toUpperCase()}_URL in Vercel` }); if (!body.dryRun) break; continue; }
    if (!UUID.test(x.fromId || '') || !UUID.test(x.intoId || '') || x.fromId === x.intoId) { results.push({ ...r, ok: false, error: 'Bad IDs' }); if (!body.dryRun) break; continue; }
    const ctx = { ...x, startedAt: new Date().toISOString() };
    const ms = {}; let t0 = Date.now();
    if (body.dryRun) {
      const [main, dup] = await Promise.all([lookup(x.type, x.intoId), lookup(x.type, x.fromId)]);
      const problems = [];
      if (main.error) problems.push('main: ' + main.error);
      if (dup.error) problems.push('duplicate: ' + dup.error);
      if (main.status === 'archived') problems.push('main is archived');
      if (dup.status === 'archived') problems.push('duplicate is already archived (merged?)');
      if (main.mergerId) problems.push('main was already merged into another parallel');
      results.push({ ...r, ok: !problems.length, dryRun: true, check: { main, dup }, error: problems.join('; ') || undefined, requests: st.map((c) => ({ url: fill(c.url, ctx), method: c.method, body: c.body ? fill(c.body, ctx) : undefined })), request: { url: fill(st[0].url, ctx), method: st[0].method, body: fill(st[0].body, ctx) } });
      continue;
    }
    if (!body.dryRun && body.check) {   // one call: check both in admin, then write
      let [main, dup] = await Promise.all([lookup(x.type, x.intoId), lookup(x.type, x.fromId)]);
      const problems = [];
      ms.check = Date.now() - t0;
      // Duplicate already gone (e.g. admin merged it as part of the set merge) → nothing to do, not a failure
      if ((dup.error === 'not found in admin' || dup.status === 'archived' || dup.mergerId) && !main.error && main.status !== 'archived') {
        results.push({ ...r, ok: true, alreadyMerged: true, check: { main, dup }, steps: ['duplicate already gone in admin — skipped'], ms }); continue;
      }
      // Kept record was itself merged away earlier (a chain: A→B then B→C) → follow it to where it lives now and merge into that
      let live = main, hops = [];
      while (!live.error && (live.mergerId || live.status === 'archived') && live.mergerId && hops.length < 5 && !hops.includes(live.mergerId)) {
        hops.push(live.mergerId); live = await lookup(x.type, live.mergerId);
      }
      if (hops.length && !live.error && live.status !== 'archived' && !live.mergerId) {
        const to = hops[hops.length - 1];
        if (to === x.fromId) { results.push({ ...r, ok: true, alreadyMerged: true, check: { main, dup }, steps: ['kept record was merged into the duplicate already — nothing to do'], ms }); continue; }
        ctx.intoId = to; r.retargeted = { from: x.intoId, to, name: live.name }; main = live;
        if (dup.error === 'not found in admin' || dup.status === 'archived' || dup.mergerId) { results.push({ ...r, ok: true, alreadyMerged: true, check: { main, dup }, steps: ['duplicate already gone in admin — skipped'], ms }); continue; }
      } else if (!main.error && (main.status === 'archived' || main.mergerId)) {
        results.push({ ...r, ok: false, mainGone: true, check: { main, dup }, error: `kept record is already ${main.mergerId ? 'merged into another record' : 'archived'} in admin${hops.length ? ' and its new home could not be found' : ''} — check it in admin, then pick the live one as KEEP`, ms }); continue;
      }
      if (main.error) problems.push('main: ' + main.error);
      if (dup.error) problems.push('duplicate: ' + dup.error);
      if (problems.length) { results.push({ ...r, ok: false, checkFailed: true, check: { main, dup }, error: problems.join('; '), ms }); break; }
    }
    if (!haveAuth) { results.push({ ...r, ok: false, error: 'Admin is not connected: link SUPERTOKENS_CONNECTION_URI and SUPERTOKENS_API_KEY to this Vercel project (same as ORDER-BOT), then redeploy' }); break; }
    let failed = null; const log = [];
    for (const c of st) {
      const call = { url: fill(c.url, ctx), method: c.method, body: c.body ? fill(c.body, ctx) : undefined };
      t0 = Date.now();
      try {
        const resp = await adminCall(call.url, { method: call.method, body: call.method === 'GET' ? undefined : call.body });
        const text = await resp.text();
        log.push(`${call.method} ${call.url.replace(API, '')} → ${resp.status}`);
        ms[call.method === 'PATCH' ? 'patch' : /merge/.test(call.url) ? 'merge' : call.method.toLowerCase()] = Date.now() - t0;
        if (!resp.ok && TIMEOUT.has(resp.status) && /merge/.test(call.url)) {
          // Cloudflare gave up waiting (~100s) but admin usually keeps merging. Check the duplicate for up to ~2 min.
          const vurl = VERIFY[x.type] ? VERIFY[x.type].replace('{id}', x.fromId) : '';
          let confirmed = false, seen = '';
          for (let k = 0; vurl && k < 12 && !confirmed; k++) {
            await new Promise((z) => setTimeout(z, 10000));
            try {
              const g = await adminCall(vurl, { method: 'GET' });
              if (g.status === 404) { confirmed = true; seen = 'duplicate gone (404)'; break; }
              const d = await g.json().catch(() => null); const o = d && d.data && !d.id ? d.data : d;
              const stt = String((o && o.status) || '').toLowerCase();
              if (o && (stt === 'archived' || stt === 'merged' || o.mergerId || o.mergedIntoId || o.mergedInto || o.deletedAt || o.archivedAt)) { confirmed = true; seen = `duplicate ${stt || 'merged'}`; }
            } catch { /* keep waiting */ }
          }
          log.push(confirmed ? `admin timed out (${resp.status}) — confirmed: ${seen}` : `admin timed out (${resp.status}) — not confirmed yet`);
          ms.merge = Date.now() - t0;
          if (!confirmed) failed = { status: resp.status, timeout: true, error: `Admin took too long to answer (HTTP ${resp.status}). The merge is probably still finishing in admin — check the duplicate in admin before retrying.` };
          if (failed) break; else continue;
        }
        if (!resp.ok) {
          failed = { status: resp.status, response: text.slice(0, 400), error: resp.status === 401 || resp.status === 403 ? (/cloudflare|attention required|just a moment/i.test(text) ? `Blocked by Cloudflare before reaching admin (HTTP ${resp.status})` : `Admin login rejected (HTTP ${resp.status}) on ${call.method} ${call.url.replace(API, '')} via ${useST ? 'SuperTokens' : token ? 'ADMIN_API_TOKEN' : 'ADMIN_API_COOKIE'}: ${text.replace(/\s+/g, ' ').slice(0, 160)}`) : `HTTP ${resp.status} on ${call.method} ${call.url.replace(API, '')}: ${plain(text).slice(0, 200)}` };
          break;
        }
      } catch (e) { failed = { error: String(e) }; break; }
    }
    results.push({ ...r, ok: !failed, steps: log, ms, ...(failed || {}) });
    if (failed && !failed.timeout) break;   // keep run order: stop at the first failure (a timeout may still finish in admin)
  }
  // log every real write to Neon (if connected) — kept even if the browser closes mid-run
  const real = results.filter((x) => !x.dryRun && (x.ok || x.steps || x.status));
  if (real.length && db.enabled()) {
    try {
      const q = await db.init();
      for (const x of real) {
        await q`INSERT INTO admin_runs (qid, type, from_id, into_id, ok, steps, error, run_by) VALUES (${x.qid || null}, ${x.type}, ${x.fromId}, ${x.intoId}, ${!!x.ok}, ${JSON.stringify(x.steps || [])}, ${x.error || null}, ${runBy})`;
        if (x.qid) await q`UPDATE merges SET status = ${x.ok ? 'done' : 'failed'}, via_api = via_api OR ${!!x.ok}, done_at = CASE WHEN ${!!x.ok} THEN now() ELSE done_at END, error = ${x.ok ? null : (x.error || null)}, updated_at = now() WHERE qid = ${x.qid}`;
      }
    } catch (e) { console.error('db log failed', e); }
  }
  res.status(200).json({ results, ran: results.filter((x) => x.ok && !x.dryRun).length });
};

// shared with api/admin-category.js (same admin sign-in + session cache)
module.exports.adminAuth = { stReady, stToken, envv, API, stDiag };
