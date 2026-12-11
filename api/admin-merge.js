// Merge — send queued merges to the Arena admin API.
// OFF until configured: each level needs MERGE_<LEVEL>_URL (see README / .env.example).
// Only super admins (SUPER_ADMIN_PIN) can call it. The admin token never leaves the server.
const LEVELS = ['sets', 'inserts', 'players', 'parallels'];
const ORDER = { sets: 0, inserts: 1, players: 2, parallels: 3 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Built-in for parallels — copied from admin's own Find Merge flow:
//   1. Merge click:   PATCH /parallels/<MAIN>   {"suggestedMergeId":"<DUPLICATE>"}
//   2. Confirm click: POST  /v2/parallels/merge {"mainId","duplicateId","startedAt","finishedAt"}
//   Result: duplicate gets status "archived", main keeps its ID.
const API = (process.env.ADMIN_API_BASE || 'https://admin-api.arenaclub.com').replace(/\/+$/, '');
const BUILT_IN = {
  parallels: [
    { url: `${API}/parallels/{intoId}`, method: 'PATCH', body: '{"suggestedMergeId":"{fromId}"}' },
    { url: `${API}/v2/parallels/merge`, method: 'POST', body: '{"mainId":"{intoId}","duplicateId":"{fromId}","startedAt":"{startedAt}","finishedAt":"{finishedAt}"}' },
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
    return res.status(200).json({ configured: Object.fromEntries(LEVELS.map((l) => [l, !!steps(l)])), auth: !!(process.env.ADMIN_API_TOKEN || process.env.ADMIN_API_COOKIE) });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }

  const pin = process.env.SUPER_ADMIN_PIN;
  if (!pin || String(body.pin || '') !== pin) return res.status(401).json({ error: 'Super admin PIN required' });

  const items = (Array.isArray(body.items) ? body.items : [])
    .filter((x) => x && LEVELS.includes(x.type))
    .sort((a, b) => ORDER[a.type] - ORDER[b.type] || (a.order || 0) - (b.order || 0));
  if (!items.length) return res.status(400).json({ error: 'Nothing to run' });

  const token = process.env.ADMIN_API_TOKEN;
  const authHeader = process.env.ADMIN_API_AUTH_HEADER || 'Authorization';
  const authPrefix = process.env.ADMIN_API_AUTH_PREFIX ?? 'Bearer ';
  const results = [];
  const cookie = process.env.ADMIN_API_COOKIE;
  const headers = () => ({ 'Content-Type': 'application/json', ...(token ? { [authHeader]: authPrefix + token, 'st-auth-mode': 'header', rid: 'session' } : {}), ...(cookie ? { Cookie: cookie } : {}) });
  async function lookup(type, id) {
    if (!READ[type]) return { note: 'no read check for this level yet' };
    if (!token && !cookie) return { note: 'no admin login set — cannot check' };
    try {
      const r = await fetch(READ[type].replace('{id}', id), { headers: headers() });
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
    if (!token && !cookie) { results.push({ ...r, ok: false, error: 'No admin login: set ADMIN_API_TOKEN (or ADMIN_API_COOKIE) in Vercel' }); break; }
    let failed = null; const log = [];
    for (const c of st) {
      const call = { url: fill(c.url, ctx), method: c.method, body: c.body ? fill(c.body, ctx) : undefined };
      try {
        const resp = await fetch(call.url, {
          method: call.method,
          headers: headers(),
          body: call.method === 'GET' ? undefined : call.body,
        });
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
  res.status(200).json({ results, ran: results.filter((x) => x.ok && !x.dryRun).length });
};
