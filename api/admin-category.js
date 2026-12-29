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

// Cards are independent, so a few run at once (admin handles each card's own requests in order). CATEGORY_CONCURRENCY, default 3 (the page runs 2 batches at once, so 6 cards in flight).
const CONC = Math.max(1, Math.min(8, Number(envv('CATEGORY_CONCURRENCY', '3')) || 3));
async function pool(list, n, fn) { let i = 0; await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const x = list[i++]; await fn(x); } })); }
let GRADER = null;   // grader id looked up once per server instance

// ===== Steps 4 and 5 — ported from TAG-BOT (arena-tag-mcp lib/admin.ts: regenerateImages / approveReview / fullCard), which works live =====
const LABEL_KEYS = ['frontLabelPictureUrl', 'backLabelPictureUrl', 'frontPrintLabelPictureUrl', 'backPrintLabelPictureUrl'];
const asAsset = (u) => {   // the review page stores storage.googleapis.com/arenaxlab/... links as assets.arenaclub.com/...?ixlib=react-9.7.0
  if (typeof u !== 'string' || !u) return u;
  const mm = u.match(/^https:\/\/storage\.googleapis\.com\/arenaxlab\/(.+)$/);
  return mm ? `https://assets.arenaclub.com/${mm[1]}${mm[1].includes('?') ? '' : '?ixlib=react-9.7.0'}` : u;
};
const needsLabels = (rec) => envv('CATEGORY_LABELS', '1') !== '0' && rec && rec.gradingCompany === 'arena_club';
const unwrap = (j) => (j && typeof j === 'object' && j.card && typeof j.card === 'object' ? j.card : j && j.data && !j.id ? j.data : j);
async function getJson(m, path) {
  const r = await adminCall(m, `${API}${path}`, { method: 'GET', _alt: true });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  if (!r.ok) throw new Error(`${path.split('?')[0]} ${r.status}: ${errText(r.status, t).slice(0, 160)}`);
  return j;
}
async function reviewTasks(m, id) {
  const j = await getJson(m, `/grading_tasks?limit=100&offset=0&search=&where=card_id=${id}`);
  const list = Array.isArray(j && j.data) ? j.data : Array.isArray(j) ? j : [];
  return list.filter((t) => t && (t.kind === 'review' || t.skill === 'review')).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
const lastGrade = (tasks) => tasks.flatMap((t) => t.grades || []).sort((a, b) => String(b.finishedAt || b.createdAt).localeCompare(String(a.finishedAt || a.createdAt)))[0] || {};
// GET /cards/{id} (same as TAG-BOT), then fill anything the slim card lacks from the card's last review grade, as the review page has it
async function loadCard(m, id) {
  const card = unwrap(await getJson(m, `/cards/${id}`));
  if (!card || card.id !== id) throw new Error('could not read card');
  let tasks = [];
  try {
    tasks = await reviewTasks(m, id);
    const last = lastGrade(tasks);
    const skip = new Set(['id', 'createdAt', 'updatedAt', 'status', 'kind', 'name', 'graderId', 'userId', 'gradingTaskId', 'cardId', 'startedAt', 'finishedAt', 'duration',
      'isVerified', 'verificationDuration', 'notes', 'tags', 'overall', 'centering', 'corners', 'edges', 'surface']);
    for (const [k, v] of Object.entries(last)) if (!skip.has(k) && (card[k] === undefined || card[k] === null) && v !== undefined && v !== null) card[k] = v;
  } catch {}
  return { card, tasks };
}
const readSport = async (m, id) => { try { return unwrap(await getJson(m, `/cards/${id}`)).sport; } catch { return undefined; } };

// Step 4 — the review page's "Publish New Data": card with the new sport → labels (Arena Club) → slab images → keep the links
async function publishCards(req, res, me, ids, sport, body) {
  const m = authMode();
  const results = [];
  await pool(ids.slice(0, 10), CONC, async (id) => {
    if (!UUID.test(String(id))) { results.push({ id, ok: false, error: 'Bad card ID' }); return; }
    if (!m.have) { results.push({ id, ok: false, error: 'Admin is not connected (SuperTokens)' }); return; }
    const steps = [];
    try {
      const { card } = await loadCard(m, id); steps.push('GET /cards');
      const before = card.sport;
      const labels = needsLabels(card);
      if (body.dryRun) { results.push({ id, ok: true, dryRun: true, before, labels, request: { method: 'PATCH', url: `${labels ? API + '/cards/generate_label_images then ' : ''}${API}/cards/generate_slab_images`, body: `{…card from GET /cards, sport:"${sport}"}` } }); return; }
      if (before === sport && card.frontSlabPictureUrl && !body.force) { results.push({ id, ok: true, status: 200, before, after: sport, step: steps.concat('already ' + sport + ' with slab images').join(' · ') }); return; }
      card.sport = sport;
      const links = {};
      if (labels) {
        const lr = await adminCall(m, `${API}/cards/generate_label_images`, { method: 'PATCH', body: JSON.stringify(card) });
        const lt = await lr.text(); steps.push(`generate_label_images → ${lr.status}`);
        if (!lr.ok) { results.push({ id, ok: false, status: lr.status, before, step: steps.join(' · '), error: 'Labels failed — ' + errText(lr.status, lt) }); return; }
        let lj = {}; try { lj = JSON.parse(lt) || {}; } catch {}
        for (const k of LABEL_KEYS) if (lj[k]) links[k] = card[k] = asAsset(lj[k]);
        if (links.frontLabelPictureUrl) links.frontV2LabelPictureUrl = card.frontV2LabelPictureUrl = links.frontLabelPictureUrl;
        if (links.backLabelPictureUrl) links.backV2LabelPictureUrl = card.backV2LabelPictureUrl = links.backLabelPictureUrl;
        if (lj.labelVersion != null) links.labelVersion = card.labelVersion = lj.labelVersion;
        if (!links.frontLabelPictureUrl) { results.push({ id, ok: false, status: lr.status, before, step: steps.join(' · '), error: `Label not rebuilt — admin returned no label (${lt.slice(0, 120)})` }); return; }
      }
      const sr = await adminCall(m, `${API}/cards/generate_slab_images`, { method: 'PATCH', body: JSON.stringify(card) });
      const st = await sr.text(); steps.push(`generate_slab_images → ${sr.status}`);
      if (!sr.ok) { results.push({ id, ok: false, status: sr.status, before, step: steps.join(' · '), error: errText(sr.status, st) }); return; }
      let sj = {}; try { sj = JSON.parse(st) || {}; } catch {}
      for (const k of ['frontSlabPictureUrl', 'backSlabPictureUrl']) if (sj[k]) links[k] = card[k] = asAsset(sj[k]);
      if (links.frontSlabPictureUrl) links.frontV2SlabPictureUrl = links.frontSlabPictureUrl;
      if (links.backSlabPictureUrl) links.backV2SlabPictureUrl = links.backSlabPictureUrl;
      // keep the new image links on the card (TAG-BOT: PATCH /cards/{id} with just the links) so step 5 picks them up
      if (Object.keys(links).length && envv('CATEGORY_SAVE_IMAGE_LINKS', 'true') !== 'false') {
        const pr = await adminCall(m, `${API}/cards/${id}`, { method: 'PATCH', body: JSON.stringify(links) });
        steps.push(`save image links → ${pr.status}`);
        if (!pr.ok) steps.push('links will be sent with the approval instead');
      }
      if (!links.frontSlabPictureUrl) steps.push('admin returned no slab links');
      results.push({ id, ok: true, status: sr.status, before, links, note: 'Images rebuilt. Card sport saves when the review is approved (step 5).', step: steps.join(' · ') });
    } catch (e) { results.push({ id, ok: false, step: steps.join(' · '), error: String(e.message || e) }); }
  });
  const real = results.filter((x) => !x.dryRun && x.status);
  if (real.length && db.enabled()) {
    try { const q = await db.init(); for (const x of real) await q`INSERT INTO admin_runs (type, from_id, into_id, ok, steps, error, run_by) VALUES (${'category_card_publish'}, ${x.id}, ${sport}, ${!!x.ok}, ${JSON.stringify(x.step ? [x.step] : [])}, ${x.error || null}, ${me.open ? null : me.email})`; } catch (e) { console.error('db log failed', e); }
  }
  if (real.some((x) => x.ok)) { MEM.clear(); if (db.enabled()) { try { const q = await db.init(); await q`DELETE FROM kv WHERE k LIKE 'mbcache:%'`; } catch {} } }
  return res.status(200).json({ results, ran: results.filter((x) => x.ok && !x.dryRun).length });
}

// Step 5 — the review page's "Approve": POST /grades/review with exactly the fields the review page sends (TAG-BOT's REVIEW_KEYS)
const REVIEW_KEYS = [
  'backAutoLabelPictureUrl', 'backLabelPictureUrl', 'backPictureId', 'backPictureUrl', 'backPrintLabelPictureUrl', 'backSlabPictureUrl',
  'backTrimmedPictureUrl', 'backV2LabelPictureUrl', 'backV2SlabPictureUrl', 'brand', 'cardId', 'cardTypeId', 'centering', 'corners', 'duration',
  'edges', 'edition', 'finishedAt', 'frontAutoLabelPictureUrl', 'frontLabelPictureUrl', 'frontPictureId', 'frontPictureUrl',
  'frontPrintLabelPictureUrl', 'frontSlabPictureUrl', 'frontTrimmedPictureUrl', 'frontV2LabelPictureUrl', 'frontV2SlabPictureUrl', 'graderId',
  'gradingCompany', 'gradingReport', 'gradingTaskId', 'holo', 'insert', 'isFullArt', 'isRelic', 'isRookie', 'kind', 'labelParallel',
  'labelPlayerName', 'labelSetName', 'labelVersion', 'language', 'name', 'overall', 'parallelId', 'parallelName', 'parallelNumber',
  'parallelTotal', 'playerName', 'rarity', 'searchBrand', 'setId', 'setName', 'setNumber', 'side', 'signature', 'slabKind', 'sport',
  'startedAt', 'status', 'subsetId', 'surface', 'team', 'userId', 'year',
];
// Card type approval (step 3) — card_type_grades has no image / slab columns
// Exact columns of ADMIN.CARD_TYPE_GRADES (Snowflake mirror, Dec 22) — only these go in a card type approval
const CT_COLS = new Set(["graderId", "gradingTaskId", "startedAt", "finishedAt", "tags", "duration", "kind", "expectedScore", "cardTypeId", "setId", "subsetId", "isRookie", "isRelic", "isShortPrint", "isSuperShortPrint", "subset", "insert", "searchBrand", "labelPlayerName", "labelSetName", "labelParallel", "brand", "endYear", "gradingCompany", "parallelName", "parallelNumber", "parallelTotal", "playerName", "setName", "setNumber", "sport", "team", "year", "parallelId", "overall", "surface", "corners", "edges", "centering", "signature", "rarity", "isFullArt", "design", "holo", "promo", "edition", "isVerified", "isSetVerified", "isInsertVerified", "isCardTypeVerified", "isParallelVerified", "cardSetId", "notes", "status", "verificationDuration", "name", "userId", "cardId", "expectedAccuracy", "side", "frontPictureId", "backPictureId", "language", "parallelid"]);
const CT_SKIP = { test: (k) => !CT_COLS.has(k) };
async function approveReviews(req, res, me, body, step) {
  const isCt = step === 'card_type';
  const m = authMode();
  const R = reviewer(me);
  const url = isCt ? envv('CATEGORY_CT_APPROVE_URL', `${API}/grades/card_type`) : envv('CATEGORY_REVIEW_URL', `${API}/grades/review`);
  const want = String(body.sport || '').trim();
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 10);
  const results = [];
  let graderId = R.graderId;
  if (GRADER) graderId = GRADER; else if (m.have && !envv('CATEGORY_REVIEW_GRADER_ID')) { try { const g = await getJson(m, `/users/${R.userId}/grader`); if (g && g.id) graderId = GRADER = g.id; } catch {} }   // TAG-BOT looks the grader up
  await pool(items, CONC, async (it) => {
    const id = String(it.cardId || ''), taskIn = String(it.reviewTaskId || '');
    if (!UUID.test(id)) { results.push({ id, ok: false, error: 'Missing card ID' }); return; }
    if (!m.have) { results.push({ id, ok: false, error: 'Admin is not connected (SuperTokens)' }); return; }
    const steps = [];
    try {
      const { card: c, tasks } = await loadCard(m, id); steps.push('GET /cards + review grade');
      const links = it.links && typeof it.links === 'object' ? it.links : {};
      const now = Date.now();
      const alias = { setId: c.setId ?? c.gradingSetId, subsetId: c.subsetId ?? c.gradingSubsetId, parallelId: c.parallelId ?? c.gradingParallelId, cardTypeId: c.cardTypeId ?? c.gradingCardTypeId };
      let payload;
      if (isCt) {
        const task = UUID.test(taskIn) ? taskIn : '';
        if (!task) { results.push({ id, ok: false, error: 'No card type task' }); return; }
        payload = { status: 'approved', kind: 'review', name: R.name, graderId, userId: R.userId, gradingTaskId: task, cardId: id,
          startedAt: new Date(now - 8000).toISOString(), finishedAt: new Date(now).toISOString(), duration: 8 };
        for (const k of CT_COLS) if (!(k in payload)) { const v = c[k] !== undefined ? c[k] : alias[k]; if (v !== undefined) payload[k] = v; }
        if (payload.side == null) payload.side = 'none';
        Object.assign(payload, { isSetVerified: true, isInsertVerified: true, isCardTypeVerified: true, isParallelVerified: true });
        try { const t3 = unwrap(await getJson(m, `/card_types/${payload.cardTypeId}`)); if (t3) payload.cardSetId = t3.cardSetId ?? null; } catch {}
        for (const k of Object.keys(payload)) if (!CT_COLS.has(k)) delete payload[k];   // never send a field the table doesn't have
      } else {
        const review = tasks[0];
        const task = (review && review.id) || (UUID.test(taskIn) ? taskIn : '');
        if (!task) { results.push({ id, ok: false, error: 'This card has no review task' }); return; }
        const last = lastGrade(tasks);
        const fixed = { status: 'approved', kind: 'review', name: R.name, graderId, userId: R.userId, gradingTaskId: task, cardId: id,
          startedAt: new Date(now - 8000).toISOString(), finishedAt: new Date(now).toISOString(), duration: 8 };
        payload = {};
        for (const k of REVIEW_KEYS) {
          payload[k] = k in fixed ? fixed[k] : k in links ? links[k] : c[k] !== undefined ? c[k] : alias[k] !== undefined ? alias[k] : last[k] !== undefined ? last[k] : null;
        }
        if (payload.side == null) payload.side = 'none';
      }
      if (want) payload.sport = want;   // the card still reads the old sport until this approval saves it
      if (body.dryRun) { results.push({ id, ok: true, dryRun: true, request: { method: 'POST', url, body: `{${isCt ? 'card type' : 'review'} grade: ${Object.keys(payload).length} fields, task ${String(payload.gradingTaskId).slice(0, 8)}…, sport "${payload.sport}", status approved}` } }); return; }
      const r = await adminCall(m, url, { method: 'POST', body: JSON.stringify(payload) });
      const t = await r.text(); steps.push(`POST ${url.replace(API, '')} → ${r.status}`);
      let out = null; try { out = JSON.parse(t); } catch {}
      let ok = r.ok && (!out || out.status === undefined || out.status === 'approved');
      let after, err = ok ? undefined : errText(r.status, t);
      if (ok && want && !isCt) {   // the review approval writes the new data onto the card — confirm it stuck (TAG-BOT re-reads with short waits)
        for (const wait of [250, 1000, 2500]) { await new Promise((z) => setTimeout(z, wait)); after = await readSport(m, id); if (after === want) break; }
        steps.push(`card sport → ${after}`);
        if (after !== undefined && after !== want) { ok = false; err = `Review approved (grade ${out && out.id ? String(out.id).slice(0, 8) + '…' : 'saved'}) but card sport is still "${after}"`; }
      }
      results.push({ id, ok, status: r.status, after, step: steps.join(' · '), gradeId: out && out.id, error: err });
    } catch (e) { results.push({ id, ok: false, step: steps.join(' · '), error: String(e.message || e) }); }
  });
  const real = results.filter((x) => !x.dryRun && x.status);
  if (real.length && db.enabled()) {
    try { const q = await db.init(); for (const x of real) await q`INSERT INTO admin_runs (type, from_id, into_id, ok, steps, error, run_by) VALUES (${isCt ? 'category_ct_approve' : 'category_review_approve'}, ${x.id}, ${x.gradeId || null}, ${!!x.ok}, ${JSON.stringify(x.step ? [x.step] : [])}, ${x.error || null}, ${me.open ? null : me.email})`; } catch (e) { console.error('db log failed', e); }
  }
  if (real.some((x) => x.ok)) { MEM.clear(); if (db.enabled()) { try { const q = await db.init(); await q`DELETE FROM kv WHERE k LIKE 'mbcache:%'`; } catch {} } }
  return res.status(200).json({ results, ran: results.filter((x) => x.ok && !x.dryRun).length });
}

// Copy a note onto the record being kept before a merge (Merge plan / Confirm Merge). Same Save as the sport change:
// read the set / card type, then send admin's full edit form with only `note` changed. { kind:'note', level:'sets'|'players', id, note, dryRun }
async function copyNote(res, me, body) {
  const level = body.level === 'sets' ? 'set' : body.level === 'players' ? 'card_type' : null;
  const id = String(body.id || ''), note = String(body.note || '').trim().slice(0, 500);
  if (!level) return res.status(400).json({ error: 'Notes can be copied for sets and players only (inserts / parallels: capture admin\'s edit request first)' });
  if (!UUID.test(id) || !note) return res.status(400).json({ error: 'id and note are required' });
  const c = call(level), m = authMode();
  if (!m.have) return res.status(400).json({ error: 'Admin is not connected (SUPERTOKENS_CONNECTION_URI / SUPERTOKENS_API_KEY)' });
  const steps = [];
  try {
    const g = await adminCall(m, fill(c.read, id, ''), { method: 'GET' });
    const gt = await g.text(); steps.push(`GET ${fill(c.read, id, '').replace(API, '')} → ${g.status}`);
    let rec = null; try { rec = JSON.parse(gt); } catch {}
    if (rec && rec.data && !rec.id) rec = rec.data;
    if (!g.ok || !rec || rec.id !== id) return res.status(200).json({ ok: false, step: steps.join(' · '), error: `Could not read the ${level === 'set' ? 'set' : 'player'} (${errText(g.status, gt).slice(0, 160)})` });
    const before = String(rec.note ?? '').trim();
    if (before === note) return res.status(200).json({ ok: true, already: true, before, step: steps.join(' · ') });
    if (before && !body.overwrite) return res.status(200).json({ ok: false, before, error: `It already has a note ("${before}") — not overwritten` });
    const form = {}; for (const k of (level === 'set' ? SET_FORM : CARD_FORM)) form[k] = k in rec ? rec[k] : null;
    form.note = note;
    if (body.dryRun) return res.status(200).json({ ok: true, dryRun: true, request: { method: c.method, url: fill(c.url, id, ''), body: form } });
    let r = await adminCall(m, fill(c.url, id, ''), { method: c.method, body: JSON.stringify(form) });
    steps.push(`${c.method} ${fill(c.url, id, '').replace(API, '')} → ${r.status}`);
    const t = await r.text(); let out = null; try { out = JSON.parse(t); } catch {}
    const after = out && (out.note ?? (out.data && out.data.note));
    const ok = r.ok && (after === undefined || String(after).trim() === note);
    if (db.enabled()) { try { const q = await db.init(); await q`INSERT INTO admin_runs (type, from_id, into_id, ok, steps, error, run_by) VALUES (${'note_' + level}, ${id}, ${note}, ${ok}, ${JSON.stringify(steps)}, ${ok ? null : t.slice(0, 300)}, ${me.open ? null : me.email})`; } catch {} }
    return res.status(200).json({ ok, before, after, step: steps.join(' · '), error: ok ? undefined : r.ok ? `Saved but note is "${after}"` : errText(r.status, t) });
  } catch (e) { return res.status(200).json({ ok: false, step: steps.join(' · '), error: String(e.message || e) }); }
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

  const kind = body.kind === 'note' ? 'note' : body.kind === 'set' ? 'set' : body.kind === 'card_type' ? 'card_type' : body.kind === 'card_publish' ? 'card_publish' : body.kind === 'review_approve' ? 'review_approve' : body.kind === 'ct_approve' ? 'ct_approve' : null;
  const sport = String(body.sport || '').trim();
  const ids = (Array.isArray(body.ids) ? body.ids : []).slice(0, 50);
  if (!kind) return res.status(400).json({ error: 'kind must be set, card_type or card_publish' });
  if (kind === 'review_approve') return approveReviews(req, res, me, body);
  if (kind === 'ct_approve') return approveReviews(req, res, me, body, 'card_type');
  if (kind === 'note') return copyNote(res, me, body);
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
