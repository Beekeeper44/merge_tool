// Merge Category — change the sport (category) on catalog sets and card types.
// GET  /api/admin-category?tile=riftbound&view=sets|cards  → rows from the tile's Metabase question (signed-in users)
// GET  /api/admin-category?config=1                        → which write calls are set up
// POST /api/admin-category { kind: 'set'|'card_type', ids: [...], sport, dryRun }  → admins only
//
// Admin sign-in is shared with admin-merge.js (SuperTokens session, or ADMIN_API_TOKEN / ADMIN_API_COOKIE).
// Write calls (override if admin uses another path — copy it from DevTools when you save a sport in admin):
//   CATEGORY_SET_URL       default {API}/sets/{id}          CATEGORY_SET_METHOD  default PATCH
//   CATEGORY_SET_BODY      default {"sport":"{sport}"}
//   CATEGORY_CARD_URL      default {API}/card_types/{id}    CATEGORY_CARD_METHOD default PATCH (PUT tried if PATCH is refused)
//   Card types copy admin's own Save (DevTools, Dec 21): read the record, then send admin's full edit form
//   with only sport changed — cardSetId, edition, isFullArt, isVerified, labelPlayerName, language, note,
//   playerName, rarity, relic, rookie, setNumber, sport, team, total. Nothing else on the card type is touched.
//   CATEGORY_CARD_BODY     optional fixed body instead, e.g. {"sport":"{sport}"}
// Metabase questions per tile: CATEGORY_RIFTBOUND_SETS_ID (50326), CATEGORY_RIFTBOUND_CARDS_ID (50328)
const A = require('./_auth');
const db = require('./db');
const { adminAuth } = require('./admin-merge');
const { stReady, stToken, envv, API, stDiag } = adminAuth;

const TILES = {
  riftbound: { sets: () => envv('CATEGORY_RIFTBOUND_SETS_ID', '50326'), cards: () => envv('CATEGORY_RIFTBOUND_CARDS_ID', '50328') },
};
const MEM = new Map();   // Metabase rows per question, shared by warm function calls
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPORT = /^[a-z0-9_:\- ]{2,40}$/i;

function call(kind) {
  const K = kind === 'set' ? 'SET' : 'CARD';
  const path = kind === 'set' ? '/sets/{id}' : '/card_types/{id}';
  return {
    url: envv(`CATEGORY_${K}_URL`, `${API}${path}`),
    method: envv(`CATEGORY_${K}_METHOD`, 'PATCH').toUpperCase(),
    body: envv(`CATEGORY_${K}_BODY`, kind === 'set' ? '{"sport":"{sport}"}' : ''),
    read: envv(`CATEGORY_${K}_READ_URL`, `${API}${path}`),
  };
}
// Admin's card type edit form fields (what admin sends on Save)
const CARD_FORM = ['cardSetId', 'edition', 'isFullArt', 'isVerified', 'labelPlayerName', 'language', 'note', 'playerName', 'rarity', 'relic', 'rookie', 'setNumber', 'sport', 'team', 'total'];
const fill = (t, id, sport) => String(t).replace(/\{id\}/g, id).replace(/\{sport\}/g, sport);

async function metabase(id) {
  const host = envv('METABASE_HOST', 'https://arena-club.metabaseapp.com').replace(/\/+$/, '');
  const key = envv('METABASE_API_KEY');
  if (!key) throw new Error('METABASE_API_KEY not set');
  const r = await fetch(`${host}/api/card/${id}/query/json`, { method: 'POST', headers: { 'x-api-key': key, 'Content-Type': 'application/json' }, body: '{}' });
  if (!r.ok) throw new Error(`Metabase question ${id}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// Same headers / fallback order as admin-merge.js
function authMode() {
  const token = process.env.ADMIN_API_TOKEN, cookie = process.env.ADMIN_API_COOKIE;
  return { token, cookie, useST: !token && !cookie && stReady(), have: !!(token || cookie || stReady()) };
}
async function headers(m, force) {
  if (m.useST) return { 'Content-Type': 'application/json', cookie: `sAccessToken=${await stToken(force)}`, 'st-auth-mode': 'cookie', rid: 'anti-csrf', origin: 'https://admin.arenaclub.com' };
  const h = process.env.ADMIN_API_AUTH_HEADER || 'Authorization', p = process.env.ADMIN_API_AUTH_PREFIX ?? 'Bearer ';
  return { 'Content-Type': 'application/json', ...(m.token ? { [h]: p + m.token, 'st-auth-mode': 'header', rid: 'session' } : {}), ...(m.cookie ? { Cookie: m.cookie } : {}) };
}
async function adminCall(m, url, opts) {
  let r = await fetch(url, { ...opts, headers: await headers(m, false) });
  if ((r.status === 401 || r.status === 403) && !m.useST && stReady()) { m.useST = true; r = await fetch(url, { ...opts, headers: await headers(m, true) }); }
  else if ((r.status === 401 || r.status === 403) && m.useST) r = await fetch(url, { ...opts, headers: await headers(m, true) });
  return r;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const me = await A.requireUser(req, res); if (!me) return;

  if (req.method === 'GET') {
    if (req.query.diag) {   // admin connection check: SuperTokens reachability, tenants, and a test sign-in
      try { return res.status(200).json(await stDiag()); } catch (e) { return res.status(200).json({ error: String(e.message || e) }); }
    }
    if (req.query.config) {
      const m = authMode();
      return res.status(200).json({ auth: m.have, via: m.useST ? 'supertokens' : m.token ? 'token' : m.cookie ? 'cookie' : 'none', set: call('set'), card: call('card_type') });
    }
    const tile = TILES[req.query.tile || 'riftbound'];
    if (!tile) return res.status(400).json({ error: 'Unknown tile' });
    const view = req.query.view === 'cards' ? 'cards' : 'sets';
    const qid = tile[view](), key = `mbcache:${qid}`, ttl = Number(envv('CATEGORY_CACHE_SECONDS', '300')) * 1000;
    const fresh = req.query.fresh === '1';
    try {
      if (!fresh) {
        const hit = MEM.get(key);
        if (hit && Date.now() - hit.at < ttl) return res.status(200).json({ rows: hit.rows, cachedAt: hit.at, cached: 'memory' });
        if (db.enabled()) {
          try {
            const q = await db.init();
            await q`CREATE TABLE IF NOT EXISTS kv (k text PRIMARY KEY, v text, exp bigint)`;
            const [row] = await q`SELECT v, exp FROM kv WHERE k = ${key}`;
            if (row && Number(row.exp) > Date.now()) {
              const v = JSON.parse(row.v); MEM.set(key, v);
              return res.status(200).json({ rows: v.rows, cachedAt: v.at, cached: 'neon' });
            }
          } catch { /* cache miss → Metabase */ }
        }
      }
      const rows = await metabase(qid), v = { rows, at: Date.now() };
      MEM.set(key, v);
      if (db.enabled()) {
        try { const q = await db.init(); await q`INSERT INTO kv (k, v, exp) VALUES (${key}, ${JSON.stringify(v)}, ${v.at + ttl}) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, exp = EXCLUDED.exp`; } catch {}
      }
      return res.status(200).json({ rows, cachedAt: v.at, cached: false });
    } catch (e) { return res.status(502).json({ error: String(e.message || e) }); }
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST' });

  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  const pin = process.env.SUPER_ADMIN_PIN;
  if (me.role !== 'admin' && !(pin && String(body.pin || '') === pin)) return res.status(403).json({ error: 'Admins only (or super admin PIN)' });

  const kind = body.kind === 'set' ? 'set' : body.kind === 'card_type' ? 'card_type' : null;
  const sport = String(body.sport || '').trim();
  const ids = (Array.isArray(body.ids) ? body.ids : []).slice(0, 50);
  if (!kind) return res.status(400).json({ error: 'kind must be set or card_type' });
  if (!SPORT.test(sport)) return res.status(400).json({ error: 'Bad sport value' });
  if (!ids.length) return res.status(400).json({ error: 'Nothing to run' });

  const c = call(kind), m = authMode();
  const results = [];
  for (const id of ids) {
    if (!UUID.test(String(id))) { results.push({ id, ok: false, error: 'Bad ID' }); continue; }
    const req1 = { url: fill(c.url, id, sport), method: c.method, body: c.body ? fill(c.body, id, sport) : '' };
    const shown = req1.body || `{…admin edit form (${CARD_FORM.length} fields) from GET, sport:"${sport}"}`;
    if (body.dryRun) {
      // read-only check: GET the record in admin so a wrong path shows up before any write
      let check = null;
      if (m.have && body.check) {
        try {
          const r = await adminCall(m, fill(c.read, id, sport), { method: 'GET' });
          const t = await r.text(); let d = null; try { d = JSON.parse(t); } catch {}
          check = r.ok ? { ok: true, sport: d && (d.sport ?? (d.data && d.data.sport)), name: d && (d.name || d.playerName || (d.data && d.data.name)) } : { ok: false, status: r.status, error: t.slice(0, 160) };
        } catch (e) { check = { ok: false, error: String(e.message || e) }; }
      }
      results.push({ id, ok: !check || check.ok, dryRun: true, request: { ...req1, body: shown }, check, error: check && !check.ok ? `read check HTTP ${check.status || ''} ${check.error || ''}`.trim() : undefined });
      continue;
    }
    if (!m.have) { results.push({ id, ok: false, error: 'Admin is not connected: link SUPERTOKENS_CONNECTION_URI and SUPERTOKENS_API_KEY (same as merges)' }); continue; }
    try {
      const steps = [];
      let sendBody = req1.body, before = null;
      if (!sendBody) {   // card type: read, then send admin's full edit form with only sport changed
        const g = await adminCall(m, fill(c.read, id, sport), { method: 'GET' });
        const gt = await g.text(); steps.push(`GET ${fill(c.read, id, sport).replace(API, '')} → ${g.status}`);
        let rec = null; try { rec = JSON.parse(gt); } catch {}
        if (rec && rec.data && !rec.id) rec = rec.data;
        if (!g.ok || !rec || rec.id !== id) { results.push({ id, ok: false, status: g.status, step: steps.join(' · '), error: `Could not read card type (HTTP ${g.status}): ${gt.replace(/\s+/g, ' ').slice(0, 160)}` }); continue; }
        before = rec.sport;
        if (before === sport) { results.push({ id, ok: true, status: 200, step: steps.concat('already ' + sport).join(' · ') }); continue; }
        const form = {}; for (const k of CARD_FORM) form[k] = k in rec ? rec[k] : null;
        form.sport = sport;
        sendBody = JSON.stringify(form);
      }
      let r = await adminCall(m, req1.url, { method: req1.method, body: sendBody });
      steps.push(`${req1.method} ${req1.url.replace(API, '')} → ${r.status}`);
      if ((r.status === 404 || r.status === 405) && req1.method === 'PATCH' && !process.env[kind === 'set' ? 'CATEGORY_SET_METHOD' : 'CATEGORY_CARD_METHOD']) {
        r = await adminCall(m, req1.url, { method: 'PUT', body: sendBody });
        steps.push(`PUT ${req1.url.replace(API, '')} → ${r.status}`);
      }
      const t = await r.text(); let out = null; try { out = JSON.parse(t); } catch {}
      const after = out && (out.sport ?? (out.data && out.data.sport));
      const ok = r.ok && (after === undefined || after === sport);
      results.push({ id, ok, status: r.status, before, after, step: steps.join(' · '),
        error: ok ? undefined : r.ok ? `Saved but sport is "${after}", not "${sport}"` : `HTTP ${r.status}: ${t.replace(/\s+/g, ' ').slice(0, 200)}` });
    } catch (e) { results.push({ id, ok: false, error: String(e.message || e) }); }
  }

  const real = results.filter((x) => !x.dryRun && (x.ok || x.status));
  if (real.length && db.enabled()) {
    try {
      const q = await db.init();
      for (const x of real) await q`INSERT INTO admin_runs (type, from_id, into_id, ok, steps, error, run_by) VALUES (${'category_' + kind}, ${x.id}, ${sport}, ${!!x.ok}, ${JSON.stringify(x.step ? [x.step] : [])}, ${x.error || null}, ${me.open ? null : me.email})`;
    } catch (e) { console.error('db log failed', e); }
  }
  if (real.some((x) => x.ok)) {   // sport changed in admin → cached rows are out of date
    MEM.clear();
    if (db.enabled()) { try { const q = await db.init(); await q`DELETE FROM kv WHERE k LIKE 'mbcache:%'`; } catch {} }
  }
  res.status(200).json({ results, ran: results.filter((x) => x.ok && !x.dryRun).length });
};
