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
// Publish to cards (admin's review page "Publish New Data", DevTools Dec 22):
//   GET  {API}/admin/v1/cards/{id} (confirmed Dec 22)  →  same card record with sport set to the card type's sport
//   PATCH {API}/cards/generate_slab_images  body = that full card record   (writes the card + rebuilds slab/label images)
//   PATCH {API}/cards/generate_label_images (Arena Club slabs only, before slab images; CATEGORY_LABEL_URL, CATEGORY_LABELS=0 turns off)
//   CATEGORY_CARD_GET_URL default {API}/admin/v1/cards/{id}   CATEGORY_PUBLISH_URL default {API}/cards/generate_slab_images
// Approve review (review page "Approve" = POST https://admin-api.arenaclub.com/grades/review, confirmed DevTools Dec 22):
//   creates an approved kind:"review" grade on the card's review task, carrying the card's data (sport included).
//   CATEGORY_REVIEW_URL       default {API}/grades/review
//   CATEGORY_REVIEW_GRADER_ID required — your grader id (bb79c574-… for Alan); approvals are credited to it
//   CATEGORY_REVIEW_USER_ID   your admin user id (2290bf05-… for Alan)      CATEGORY_REVIEW_NAME  e.g. Alan Bailey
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
    body: envv(`CATEGORY_${K}_BODY`, ''),
    read: envv(`CATEGORY_${K}_READ_URL`, `${API}${path}`),
  };
}
// Admin's card type edit form fields (what admin sends on Save)
const SET_FORM = ['brand', 'endYear', 'isVerified', 'labelName', 'name', 'note', 'searchBrand', 'setId', 'sport', 'url', 'year'];   // admin set edit form (PATCH /sets/{id}, Dec 22)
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
  const { _alt, ...fo } = opts; opts = { ...fo, _alt };
  let r = await fetch(url, { ...fo, headers: await headers(m, false) });
  if ((r.status === 401 || r.status === 403) && !m.useST && stReady()) { m.useST = true; r = await fetch(url, { ...fo, headers: await headers(m, true) }); }
  else if ((r.status === 401 || r.status === 403) && m.useST) r = await fetch(url, { ...fo, headers: await headers(m, true) });
  // Reads: admin's own app reads cards at /admin/v1/cards/{id} (DevTools Dec 22). If a GET 404s, try the other path style once.
  if (r.status === 404 && !opts._alt && (opts.method || 'GET') === 'GET' && url.startsWith(API)) {
    const rest = url.slice(API.length);
    const alt = rest.startsWith('/admin/v1/') ? API + rest.slice('/admin/v1'.length) : API + '/admin/v1' + rest;
    const r2 = await adminCall(m, alt, { ...opts, _alt: true }).catch(() => null);
    if (r2 && r2.ok) return r2;
  }
  return r;
}

// Admin returns an HTML error page with the database message in <pre>; pull out the actual reason (the part after the SQL).
function errText(status, t) {
  let x = String(t || '');
  const pre = x.match(/<pre>([\s\S]*?)<\/pre>/i); if (pre) x = pre[1];
  x = x.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const cut = x.lastIndexOf(' - ');
  const why = cut > 0 ? x.slice(cut + 3) : x;
  return `HTTP ${status}: ${why.slice(0, 300)}${cut > 0 ? `  [${x.slice(0, 60)}…]` : ''}`;
}

// Who the approvals are credited to. Defaults are Alan's own admin IDs from his DevTools captures (Dec 21–22);
// Vercel env vars override them (set them if someone else runs approvals).
const reviewer = (me) => ({
  graderId: envv('CATEGORY_REVIEW_GRADER_ID', 'bb79c574-5319-4368-88d3-67d75a73b6d2'),
  userId: envv('CATEGORY_REVIEW_USER_ID', '2290bf05-5cae-4a26-89a8-1c1360166c7f'),
  name: envv('CATEGORY_REVIEW_NAME', 'Alan Bailey'),
});

// Publish the card type's sport onto each card, like the review page's "Publish New Data"
const LABEL_BLANK = ['frontLabelPictureUrl', 'backLabelPictureUrl', 'frontPrintLabelPictureUrl', 'backPrintLabelPictureUrl', 'frontAutoLabelPictureUrl', 'backAutoLabelPictureUrl',
  'frontV2LabelPictureUrl', 'backV2LabelPictureUrl', 'frontSlabPictureUrl', 'backSlabPictureUrl', 'frontV2SlabPictureUrl', 'backV2SlabPictureUrl'];
const needsLabels = (rec) => envv('CATEGORY_LABELS', '1') !== '0' && rec && rec.gradingCompany === 'arena_club';
async function publishCards(req, res, me, ids, sport, body) {
  const m = authMode();
  const getUrl = (id) => envv('CATEGORY_CARD_GET_URL', `${API}/admin/v1/cards/{id}`).replace(/\{id\}/g, encodeURIComponent(id));
  const pubUrl = envv('CATEGORY_PUBLISH_URL', `${API}/cards/generate_slab_images`);
  const labelUrl = envv('CATEGORY_LABEL_URL', `${API}/cards/generate_label_images`);
  const results = [];
  for (const id of ids.slice(0, 10)) {
    if (!UUID.test(String(id))) { results.push({ id, ok: false, error: 'Bad card ID' }); continue; }
    if (!m.have) { results.push({ id, ok: false, error: 'Admin is not connected (SuperTokens)' }); continue; }
    const steps = [];
    try {
      const g = await adminCall(m, getUrl(id), { method: 'GET' });
      const gt = await g.text(); steps.push(`GET /admin/v1/cards/${id.slice(0, 8)}… → ${g.status}`);
      let rec = null; try { rec = JSON.parse(gt); } catch {}
      if (rec && rec.data && !rec.id) rec = rec.data;
      if (!g.ok || !rec || rec.id !== id) { results.push({ id, ok: false, status: g.status, step: steps.join(' · '), error: `Could not read card (HTTP ${g.status}): ${gt.replace(/\s+/g, ' ').slice(0, 160)}` }); continue; }
      const before = rec.sport;
      if (body.dryRun) { results.push({ id, ok: true, dryRun: true, before, labels: needsLabels(rec), request: { method: 'PATCH', url: (needsLabels(rec) ? labelUrl + ' then ' : '') + pubUrl, body: `{…card record from GET, sport:"${sport}"}` } }); continue; }
      const hasSlab = !!(rec.frontSlabPictureUrl || rec.frontV2SlabPictureUrl);
      if (before === sport && hasSlab && !body.force) { results.push({ id, ok: true, status: 200, before, after: sport, step: steps.concat('already ' + sport + ' with slab images').join(' · ') }); continue; }
      rec.sport = sport;
      // Arena Club slabs: rebuild the labels first (admin's PATCH /cards/generate_label_images, DevTools Dec 22 — Ahri 8AC004407019).
      // Admin sends the card record with the label/slab image fields blanked; the response holds the new label URLs + labelVersion,
      // which go into the record before the slab images are generated from it.
      if (needsLabels(rec)) {
        const lb = { ...rec }; for (const f of LABEL_BLANK) lb[f] = null;
        const lr = await adminCall(m, labelUrl, { method: 'PATCH', body: JSON.stringify(lb) });
        const lt = await lr.text(); steps.push(`PATCH /cards/generate_label_images → ${lr.status}`);
        if (!lr.ok) { results.push({ id, ok: false, status: lr.status, before, step: steps.join(' · '), error: 'Labels failed — ' + errText(lr.status, lt) }); continue; }
        let lj = null; try { lj = JSON.parse(lt); } catch {}
        if (lj && lj.data && !lj.frontLabelPictureUrl) lj = lj.data;
        if (lj && typeof lj === 'object') Object.assign(rec, lj);
      }
      const r = await adminCall(m, pubUrl, { method: 'PATCH', body: JSON.stringify(rec) });
      const t = await r.text(); steps.push(`PATCH /cards/generate_slab_images → ${r.status}`);
      let after;
      if (r.ok) {   // read back to confirm the card now carries the sport
        try { const g2 = await adminCall(m, getUrl(id), { method: 'GET' }); let r2 = null; try { r2 = JSON.parse(await g2.text()); } catch {} if (r2 && r2.data && !r2.id) r2 = r2.data; after = r2 && r2.sport; steps.push(`check → ${after}`); } catch {}
      }
      // Live test Dec 22 (Calm Rune 8AC004397494): generate_slab_images returns OK but does not save sport on the card —
      // the card picks up the new sport when the review is approved (step 5). So Publish passes on HTTP OK and just notes the sport.
      const ok = r.ok;
      if (ok && after !== undefined && after !== sport) steps.push(`card sport saves at step 5 (Approve review)`);
      results.push({ id, ok, status: r.status, before, after, note: ok && after !== sport ? 'Images rebuilt. Card sport saves when the review is approved (step 5).' : undefined, step: steps.join(' · '),
        error: ok ? undefined : errText(r.status, t) });
    } catch (e) { results.push({ id, ok: false, step: steps.join(' · '), error: String(e.message || e) }); }
  }
  const real = results.filter((x) => !x.dryRun && x.status);
  if (real.length && db.enabled()) {
    try { const q = await db.init(); for (const x of real) await q`INSERT INTO admin_runs (type, from_id, into_id, ok, steps, error, run_by) VALUES (${'category_card_publish'}, ${x.id}, ${sport}, ${!!x.ok}, ${JSON.stringify(x.step ? [x.step] : [])}, ${x.error || null}, ${me.open ? null : me.email})`; } catch (e) { console.error('db log failed', e); }
  }
  if (real.some((x) => x.ok)) { MEM.clear(); if (db.enabled()) { try { const q = await db.init(); await q`DELETE FROM kv WHERE k LIKE 'mbcache:%'`; } catch {} } }
  return res.status(200).json({ results, ran: results.filter((x) => x.ok && !x.dryRun).length });
}

// Approve the review on each card (like the review page's Approve button)
const REVIEW_FROM_CARD = ['cardTypeId', 'overall', 'centering', 'corners', 'edges', 'surface', 'signature', 'gradingReport', 'year', 'sport', 'team', 'playerName', 'brand', 'setName', 'setNumber', 'parallelName', 'gradingCompany',
  'frontPictureUrl', 'backPictureUrl', 'frontLabelPictureUrl', 'backLabelPictureUrl', 'frontSlabPictureUrl', 'backSlabPictureUrl', 'isRookie', 'isRelic', 'insert', 'searchBrand', 'labelSetName', 'labelPlayerName', 'labelParallel',
  'rarity', 'isFullArt', 'holo', 'edition', 'setId', 'subsetId', 'parallelId', 'frontTrimmedPictureUrl', 'backTrimmedPictureUrl', 'frontV1LabelPictureUrl', 'backV1LabelPictureUrl', 'frontV2LabelPictureUrl', 'backV2LabelPictureUrl',
  'frontPrintLabelPictureUrl', 'backPrintLabelPictureUrl', 'frontV1SlabPictureUrl', 'backV1SlabPictureUrl', 'frontV2SlabPictureUrl', 'backV2SlabPictureUrl', 'language', 'labelVersion', 'slabKind', 'frontAutoLabelPictureUrl', 'backAutoLabelPictureUrl',
  'endYear', 'parallelNumber', 'parallelTotal', 'frontPictureId', 'backPictureId'];
async function approveReviews(req, res, me, body, step) {
  const isCt = step === 'card_type';
  const m = authMode();
  const { graderId, userId, name } = reviewer(me);
  const getUrl = (id) => envv('CATEGORY_CARD_GET_URL', `${API}/admin/v1/cards/{id}`).replace(/\{id\}/g, encodeURIComponent(id));
  const url = isCt ? envv('CATEGORY_CT_APPROVE_URL', `${API}/grades/card_type`) : envv('CATEGORY_REVIEW_URL', `${API}/grades/review`);
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 10);
  const results = [];
  for (const it of items) {
    const id = String(it.cardId || ''), task = String(it.reviewTaskId || '');
    if (!UUID.test(id) || !UUID.test(task)) { results.push({ id, ok: false, error: 'Missing card or review task ID' }); continue; }
    if (!graderId && !body.dryRun) { results.push({ id, ok: false, error: 'Set CATEGORY_REVIEW_GRADER_ID (and CATEGORY_REVIEW_USER_ID / _NAME) in Vercel first' }); continue; }
    if (!m.have) { results.push({ id, ok: false, error: 'Admin is not connected (SuperTokens)' }); continue; }
    const steps = [];
    try {
      const g = await adminCall(m, getUrl(id), { method: 'GET' });
      const gt = await g.text(); steps.push(`GET card → ${g.status}`);
      let rec = null; try { rec = JSON.parse(gt); } catch {}
      if (rec && rec.data && !rec.id) rec = rec.data;
      if (!g.ok || !rec || rec.id !== id) { results.push({ id, ok: false, status: g.status, step: steps.join(' · '), error: `Could not read card (HTTP ${g.status})` }); continue; }
      const now = Date.now();
      const payload = { graderId, gradingTaskId: task, startedAt: new Date(now - 8000).toISOString(), finishedAt: new Date(now).toISOString(), duration: 8, kind: 'review', status: 'approved',
        name, userId, cardId: id, side: 'none' };   // fields as in admin's own POST /grades/review (DevTools Dec 22, Ahri 793a0009…)
      for (const k of REVIEW_FROM_CARD) if (k in rec) payload[k] = rec[k];   // only fields the card really has — sending made-up ones (e.g. V1 label urls, endYear) breaks admin's insert
      const want = String(body.sport || '').trim(); if (want) payload.sport = want;   // the card still reads the old sport until this approval saves it
      if (isCt) {   // card type step approval (Dec 21 payload): verified flags on, card set id from the card type
        Object.assign(payload, { isSetVerified: true, isInsertVerified: true, isCardTypeVerified: true, isParallelVerified: true });
        try { const ctUrl = envv('CATEGORY_CARD_READ_URL', `${API}/card_types/{id}`).replace(/\{id\}/g, rec.cardTypeId); const g3 = await adminCall(m, ctUrl, { method: 'GET' }); let t3 = null; try { t3 = JSON.parse(await g3.text()); } catch {} if (t3 && t3.data && !t3.id) t3 = t3.data; if (t3) payload.cardSetId = t3.cardSetId ?? null; } catch {}
      }
      if (body.dryRun) { results.push({ id, ok: true, dryRun: true, request: { method: 'POST', url, body: `{${isCt ? 'card type' : 'review'} grade: task ${task.slice(0, 8)}…, sport "${payload.sport}", status approved}` } }); continue; }
      const r = await adminCall(m, url, { method: 'POST', body: JSON.stringify(payload) });
      const t = await r.text(); steps.push(`POST ${url.replace(API, '')} → ${r.status}`);
      let out = null; try { out = JSON.parse(t); } catch {}
      let ok = r.ok && (!out || out.status === undefined || out.status === 'approved');
      let after, err = ok ? undefined : errText(r.status, t);
      if (ok && want && !isCt) {   // the review approval is what writes the new data onto the card — confirm it stuck
        try { const g2 = await adminCall(m, getUrl(id), { method: 'GET' }); let r2 = null; try { r2 = JSON.parse(await g2.text()); } catch {} if (r2 && r2.data && !r2.id) r2 = r2.data; after = r2 && r2.sport; steps.push(`card sport → ${after}`); } catch {}
        if (after !== undefined && after !== want) { ok = false; err = `Review approved (grade ${out && out.id ? String(out.id).slice(0, 8) + '…' : 'saved'}) but card sport is still "${after}"`; }
      }
      results.push({ id, ok, status: r.status, after, step: steps.join(' · '), gradeId: out && out.id, error: err });
    } catch (e) { results.push({ id, ok: false, step: steps.join(' · '), error: String(e.message || e) }); }
  }
  const real = results.filter((x) => !x.dryRun && x.status);
  if (real.length && db.enabled()) {
    try { const q = await db.init(); for (const x of real) await q`INSERT INTO admin_runs (type, from_id, into_id, ok, steps, error, run_by) VALUES (${isCt ? 'category_ct_approve' : 'category_review_approve'}, ${x.id}, ${x.gradeId || null}, ${!!x.ok}, ${JSON.stringify(x.step ? [x.step] : [])}, ${x.error || null}, ${me.open ? null : me.email})`; } catch (e) { console.error('db log failed', e); }
  }
  if (real.some((x) => x.ok)) { MEM.clear(); if (db.enabled()) { try { const q = await db.init(); await q`DELETE FROM kv WHERE k LIKE 'mbcache:%'`; } catch {} } }
  return res.status(200).json({ results, ran: results.filter((x) => x.ok && !x.dryRun).length });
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
      return res.status(200).json({ review: !!reviewer(me).graderId, auth: m.have, via: m.useST ? 'supertokens' : m.token ? 'token' : m.cookie ? 'cookie' : 'none', set: call('set'), card: call('card_type') });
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

  const kind = body.kind === 'set' ? 'set' : body.kind === 'card_type' ? 'card_type' : body.kind === 'card_publish' ? 'card_publish' : body.kind === 'review_approve' ? 'review_approve' : body.kind === 'ct_approve' ? 'ct_approve' : null;
  const sport = String(body.sport || '').trim();
  const ids = (Array.isArray(body.ids) ? body.ids : []).slice(0, 50);
  if (!kind) return res.status(400).json({ error: 'kind must be set, card_type or card_publish' });
  if (kind === 'review_approve') return approveReviews(req, res, me, body);
  if (kind === 'ct_approve') return approveReviews(req, res, me, body, 'card_type');
  if (!SPORT.test(sport)) return res.status(400).json({ error: 'Bad sport value' });
  if (!ids.length) return res.status(400).json({ error: 'Nothing to run' });

  if (kind === 'card_publish') return publishCards(req, res, me, ids, sport, body);
  if (kind === 'review_approve') return approveReviews(req, res, me, body);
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
      if (!sendBody) {   // set / card type: read, then send admin's full edit form with only sport changed
        const g = await adminCall(m, fill(c.read, id, sport), { method: 'GET' });
        const gt = await g.text(); steps.push(`GET ${fill(c.read, id, sport).replace(API, '')} → ${g.status}`);
        let rec = null; try { rec = JSON.parse(gt); } catch {}
        if (rec && rec.data && !rec.id) rec = rec.data;
        if (!g.ok || !rec || rec.id !== id) { results.push({ id, ok: false, status: g.status, step: steps.join(' · '), error: `Could not read ${kind === 'set' ? 'set' : 'card type'} (HTTP ${g.status}): ${gt.replace(/\s+/g, ' ').slice(0, 160)}` }); continue; }
        before = rec.sport;
        if (before === sport) { results.push({ id, ok: true, status: 200, step: steps.concat('already ' + sport).join(' · ') }); continue; }
        const form = {}; for (const k of (kind === 'set' ? SET_FORM : CARD_FORM)) form[k] = k in rec ? rec[k] : null;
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
