const A = require('./_auth');
// Shared store (Neon). GET → { enabled, merges, reviews }. POST { merges:[...], deleteMerges:[qid], reviews:{ key: value|null } }
const db = require('./db');
const row = (r) => ({ ...(r.data || {}), qid: r.qid, type: r.type, status: r.status, fromId: r.from_id, fromName: r.from_name, fromCards: r.from_cards,
  intoId: r.into_id, intoName: r.into_name, intoCards: r.into_cards, scope: r.scope, adminUrl: r.admin_url, viaApi: r.via_api, manual: r.manual,
  override: r.override, note: r.note, error: r.error, at: r.created_at, doneAt: r.done_at });
module.exports = async (req, res) => {
  const me = await A.requireUser(req, res); if (!me) return;
  res.setHeader('Cache-Control', 'no-store');
  if (!db.enabled()) return res.status(200).json({ enabled: false });
  try {
    const q = await db.init();
    if (req.method === 'GET') {
      const [m, r] = await Promise.all([q`SELECT * FROM merges ORDER BY created_at DESC LIMIT 5000`, q`SELECT key, value FROM reviews`]);
      return res.status(200).json({ enabled: true, merges: m.map(row), reviews: Object.fromEntries(r.map((x) => [x.key, x.value])) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST' });
    let body = req.body || {};
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    const merges = Array.isArray(body.merges) ? body.merges.slice(0, 2000) : [];
    await db.upsertMerges(q, merges.map((m) => ({ ...m, runBy: m.runBy || (me.open ? null : me.email) })));
    const del = Array.isArray(body.deleteMerges) ? body.deleteMerges.map(String).slice(0, 2000) : [];
    if (del.length) await q`DELETE FROM merges WHERE qid = ANY(${del}) AND NOT (status = 'done' AND via_api)`;
    for (const [k, v] of Object.entries(body.reviews || {}).slice(0, 2000)) {
      if (!String(k).startsWith('dupcheck:merged:')) continue;
      if (v == null) await q`DELETE FROM reviews WHERE key = ${k}`;
      else await q`INSERT INTO reviews (key, value) VALUES (${k}, ${String(v)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    }
    res.status(200).json({ ok: true, saved: merges.length, deleted: del.length });
  } catch (e) { res.status(500).json({ error: 'Database: ' + String(e.message || e) }); }
};
