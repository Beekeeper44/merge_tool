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
let stCache = null;
function stReady() { return !!(envv('SUPERTOKENS_CONNECTION_URI') && envv('SUPERTOKENS_API_KEY') && SESSION_USER()); }
let stInflight = null;
function stToken(force) {
  if (!force && stCache && stCache.exp - Date.now() > 60000) return Promise.resolve(stCache.token);
  if (!stInflight) stInflight = stNew().finally(() => { stInflight = null; });
  return stInflight;
}
async function stNew() {
  const uri = envv('SUPERTOKENS_CONNECTION_URI').replace(/\/$/, '');
  const r = await fetch(`${uri}/recipe/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'api-key': envv('SUPERTOKENS_API_KEY'), rid: 'session', 'cdi-version': envv('SUPERTOKENS_CDI_VERSION', '2.21') },
    body: JSON.stringify({ userId: SESSION_USER(), userDataInJWT: {}, userDataInDatabase: {}, enableAntiCsrf: false, useDynamicSigningKey: true }),
  });
  const j = await r.json().catch(() => ({}));
  const t = j && j.accessToken && j.accessToken.token;
  if (!r.ok || !t) throw new Error(`Admin sign-in failed (SuperTokens HTTP ${r.status})`);
  stCache = { token: t, exp: Number(j.accessToken.expiry) || Date.now() + 30 * 60 * 1000 };
  return t;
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
const READ = { parallels: `${API}/parallels/{id}` };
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
  const useST = !token && !cookie && stReady();
  const haveAuth = !!(token || cookie || useST);
  async function headers(force) {
    if (useST) return { 'Content-Type': 'application/json', cookie: `sAccessToken=${await stToken(force)}`, 'st-auth-mode': 'cookie', rid: 'anti-csrf', origin: 'https://admin.arenaclub.com' };
    return { 'Content-Type': 'application/json', ...(token ? { [authHeader]: authPrefix + token, 'st-auth-mode': 'header', rid: 'session' } : {}), ...(cookie ? { Cookie: cookie } : {}) };
  }
  // one retry with a fresh session on 401
  async function adminCall(url, opts) {
    let r = await fetch(url, { ...opts, headers: await headers(false) });
    if (r.status === 401 && useST) r = await fetch(url, { ...opts, headers: await headers(true) });
    return r;
  }
  async function lookup(type, id) {
    if (!READ[type]) return { note: 'no read check for this level yet' };
    if (!haveAuth) return { note: 'no admin login set — cannot check' };
    try {
      const r = await adminCall(READ[type].replace('{id}', id), { method: 'GET' });
      if (r.status === 401 || r.status === 403) return { error: `admin login rejected (HTTP ${r.status})` };
      if (r.status === 404) return { error: 'not found in admin' };
      if (!r.ok) return { error: `HTTP ${r.status}` };
      const d = await r.json();
      return { name: d.name, total: d.total, status: d.status, mergerId: d.mergerId, suggestedMergeId: d.suggestedMergeId };
    } catch (e) { return { error: String(e) }; }
  }

  for (const x of items) {
    const st = steps(x.type);
    const r = { qid: x.qid, type: x.type, fromId: x.fromId, intoId: x.intoId };
    if (!st) { results.push({ ...r, ok: false, error: `Not set up yet for ${x.type}: add MERGE_${x.type.toUpperCase()}_URL in Vercel` }); if (!body.dryRun) break; continue; }
    if (!UUID.test(x.fromId || '') || !UUID.test(x.intoId || '') || x.fromId === x.intoId) { results.push({ ...r, ok: false, error: 'Bad IDs' }); if (!body.dryRun) break; continue; }
    const ctx = { ...x, startedAt: new Date().toISOString() };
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
      const [main, dup] = await Promise.all([lookup(x.type, x.intoId), lookup(x.type, x.fromId)]);
      const problems = [];
      if (main.error) problems.push('main: ' + main.error);
      if (dup.error) problems.push('duplicate: ' + dup.error);
      if (main.status === 'archived') problems.push('main is archived');
      if (dup.status === 'archived') problems.push('duplicate is already archived (merged?)');
      if (main.mergerId) problems.push('main was already merged into another parallel');
      if (problems.length) { results.push({ ...r, ok: false, checkFailed: true, check: { main, dup }, error: problems.join('; ') }); break; }
    }
    if (!haveAuth) { results.push({ ...r, ok: false, error: 'Admin is not connected: link SUPERTOKENS_CONNECTION_URI and SUPERTOKENS_API_KEY to this Vercel project (same as ORDER-BOT), then redeploy' }); break; }
    let failed = null; const log = [];
    for (const c of st) {
      const call = { url: fill(c.url, ctx), method: c.method, body: c.body ? fill(c.body, ctx) : undefined };
      try {
        const resp = await adminCall(call.url, { method: call.method, body: call.method === 'GET' ? undefined : call.body });
        const text = await resp.text();
        log.push(`${call.method} ${call.url.replace(API, '')} → ${resp.status}`);
        if (!resp.ok) {
          failed = { status: resp.status, response: text.slice(0, 400), error: resp.status === 401 || resp.status === 403 ? `Admin login rejected (HTTP ${resp.status}) — token/cookie expired or not allowed` : `HTTP ${resp.status} on ${call.method} ${call.url.replace(API, '')}: ${text.slice(0, 200)}` };
          break;
        }
      } catch (e) { failed = { error: String(e) }; break; }
    }
    results.push({ ...r, ok: !failed, steps: log, ...(failed || {}) });
    if (failed) break;   // keep run order: stop at the first failure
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
