const A = require('./_auth');
// Merge — Metabase proxy
// Env: METABASE_HOST, METABASE_API_KEY,
//      SETS_QUESTION_ID, INSERTS_QUESTION_ID, PLAYERS_QUESTION_ID, PARALLELS_QUESTION_ID

const TEXT_TAGS = {
  sets:      ['category', 'set_contains', 'set_id', 'year', 'include_all'],
  inserts:   ['category', 'sets', 'set_contains', 'set_id', 'insert_id', 'insert_contains', 'include_all'],
  players:   ['category', 'sets', 'set_contains', 'set_id', 'insert_id', 'insert_contains', 'player_name', 'include_all'],
  parallels: ['category', 'sets', 'set_contains', 'set_id', 'insert_id', 'insert_contains', 'player_name', 'parallel_contains', 'include_all'],
};

// Which variables each Metabase question actually has (cached 5 min).
// Reads them three ways because Metabase versions store them differently:
// template-tags (old + new query format), the card's parameters, and {{name}} in the SQL text.
const tagCache = new Map();
function cardVars(card) {
  const names = new Set(), ids = {};
  const dq = card.dataset_query || {};
  const tagSets = [dq.native && dq.native['template-tags'], ...((dq.stages || []).map((st) => st && (st['template-tags'] || st.templateTags)))];
  for (const t of tagSets) {
    if (!t) continue;
    if (Array.isArray(t)) t.forEach((x) => x && x.name && names.add(x.name));
    else Object.entries(t).forEach(([k, x]) => names.add((x && x.name) || k));
  }
  for (const p of card.parameters || []) {
    const tgt = JSON.stringify(p.target || []);
    const m = tgt.match(/"template-tag",\s*(?:\{[^}]*\}\s*,\s*)?"([^"]+)"/) || tgt.match(/"template-tag","([^"]+)"/);
    const name = (m && m[1]) || p.slug;
    if (name) { names.add(name); if (p.id) ids[name] = p.id; }
  }
  const sql = [dq.native && dq.native.query, ...((dq.stages || []).map((st) => st && typeof st.native === 'string' ? st.native : ''))].filter(Boolean).join('\n');
  for (const m of sql.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) names.add(m[1]);
  return { names, ids, hasSql: !!sql };
}
async function questionTags(host, key, id) {
  const hit = tagCache.get(id);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.v;
  const r = await fetch(`${host}/api/card/${id}`, { headers: { 'x-api-key': key } });
  if (!r.ok) throw new Error(`Could not read Metabase question ${id} (HTTP ${r.status})`);
  const v = cardVars(await r.json());
  tagCache.set(id, { at: Date.now(), v });
  return v;
}

module.exports = async (req, res) => {
  const me = await A.requireUser(req, res); if (!me) return;
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POST only' });
    return;
  }

  const host = (process.env.METABASE_HOST || 'https://arena-club.metabaseapp.com').replace(/\/+$/, '');
  const key = process.env.METABASE_API_KEY;
  if (!host || !key) {
    res.status(500).json({ error: 'METABASE_HOST / METABASE_API_KEY not set' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const view = body && body.view;
  const filters = (body && body.filters) || {};

  // Metabase questions (env vars override these defaults)
  const QUESTION_IDS = {
    sets:      process.env.SETS_QUESTION_ID      || '49567',
    inserts:   process.env.INSERTS_QUESTION_ID   || '49568',
    players:   process.env.PLAYERS_QUESTION_ID   || '49569',
    parallels: process.env.PARALLELS_QUESTION_ID || '49570',
  };
  const questionId = TEXT_TAGS[view] ? QUESTION_IDS[view] : null;

  if (!questionId) {
    res.status(400).json({ error: `Unknown view or question ID not set for "${view}"` });
    return;
  }

  const wanted = TEXT_TAGS[view].filter((tag) => typeof filters[tag] === 'string' && filters[tag].trim() !== '');

  // Make sure the question has every variable we're about to send.
  // A missing search variable would silently return unfiltered results, so stop with a clear message instead.
  let info = null;
  try { info = await questionTags(host, key, questionId); } catch (err) { info = null; }
  const have = info && info.names.size ? info.names : null;
  // Only stop if we could read the SQL and the {{variable}} really isn't in it
  if (have && info.hasSql) {
    const missing = wanted.filter((t) => !have.has(t) && t !== 'include_all');
    if (missing.length) {
      res.status(400).json({
        error: `Metabase question ${questionId} (${view}) is missing variable${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`,
        detail: `Open ${host}/question/${questionId}, paste the latest SQL, and make sure ${missing.map((m) => '{{' + m + '}}').join(', ')} ${missing.length > 1 ? 'are Text variables' : 'is a Text variable'}.`,
      });
      return;
    }
  }

  const parameters = wanted
    .filter((tag) => !have || have.has(tag))   // skip variables the question doesn't have (the app still narrows the rows)
    .map((tag) => ({
      ...(info && info.ids[tag] ? { id: info.ids[tag] } : {}),
      type: 'category',
      target: ['variable', ['template-tag', tag]],
      value: filters[tag].trim(),
    }));

  try {
    // /query/json returns every row as objects (no 2,000-row cap)
    const mb = await fetch(`${host}/api/card/${questionId}/query/json`, {
      method: 'POST',
      headers: {
        'x-api-key': key,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ parameters: JSON.stringify(parameters), format_rows: 'false' }).toString(),
    });

    const text = await mb.text();
    if (!mb.ok) {
      res.status(mb.status).json({ error: `Metabase ${mb.status}`, detail: text.slice(0, 500) });
      return;
    }

    let rows;
    try { rows = JSON.parse(text); } catch {
      res.status(502).json({ error: 'Metabase returned non-JSON', detail: text.slice(0, 500) });
      return;
    }
    if (rows && !Array.isArray(rows) && (rows.error || rows.status === 'failed')) {
      res.status(400).json({ error: `Metabase question ${questionId} (${view}) failed`, detail: String(rows.error || JSON.stringify(rows)).slice(0, 500) });
      return;
    }
    if (!Array.isArray(rows)) {
      res.status(502).json({ error: 'Unexpected Metabase response', detail: rows });
      return;
    }

    // Compact: column list + arrays, long text trimmed, kept under Vercel's 4.5 MB response limit
    const cols = rows.length ? Object.keys(rows[0]) : [];
    const trim = (v) => (typeof v === 'string' && v.length > 600 ? v.slice(0, 600) + '…' : v);
    let data = rows.map((r) => cols.map((c) => trim(r[c])));
    let truncated = false;
    const LIMIT = 4_000_000;
    let size = JSON.stringify(data).length;
    if (size > LIMIT) {
      const keep = Math.floor(data.length * (LIMIT / size) * 0.95);
      // keep whole duplicate groups
      const gi = cols.indexOf('GROUP_KEY');
      let n = keep;
      if (gi >= 0) while (n > 0 && n < data.length && data[n][gi] === data[n - 1][gi]) n--;
      data = data.slice(0, n); truncated = true;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ cols, data, total: rows.length, truncated });
  } catch (err) {
    res.status(500).json({ error: 'Request to Metabase failed', detail: String(err) });
  }
};
module.exports.cardVars = cardVars;
