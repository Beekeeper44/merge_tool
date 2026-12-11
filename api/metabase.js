// Merge — Metabase proxy
// Env: METABASE_HOST, METABASE_API_KEY,
//      SETS_QUESTION_ID, INSERTS_QUESTION_ID, PLAYERS_QUESTION_ID, PARALLELS_QUESTION_ID

const TEXT_TAGS = {
  sets:      ['category', 'set_contains', 'set_id', 'year', 'include_all'],
  inserts:   ['category', 'sets', 'set_contains', 'set_id', 'insert_id', 'insert_contains', 'include_all'],
  players:   ['category', 'sets', 'set_contains', 'set_id', 'insert_id', 'insert_contains', 'player_name', 'include_all'],
  parallels: ['category', 'sets', 'set_contains', 'set_id', 'insert_id', 'insert_contains', 'player_name', 'parallel_contains', 'include_all'],
};

// Which variables each Metabase question actually has (cached 5 min)
const tagCache = new Map();
async function questionTags(host, key, id) {
  const hit = tagCache.get(id);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.tags;
  const r = await fetch(`${host}/api/card/${id}`, { headers: { 'x-api-key': key } });
  if (!r.ok) throw new Error(`Could not read Metabase question ${id} (HTTP ${r.status})`);
  const card = await r.json();
  const dq = card.dataset_query || {};
  const tags = (dq.native && dq.native['template-tags'])
    || (dq.stages && dq.stages[0] && dq.stages[0]['template-tags'])
    || {};
  const names = new Set(Object.keys(tags));
  tagCache.set(id, { at: Date.now(), tags: names });
  return names;
}

module.exports = async (req, res) => {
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
  let have;
  try { have = await questionTags(host, key, questionId); } catch (err) { have = null; }
  if (have && have.size) {
    const missing = wanted.filter((t) => !have.has(t) && t !== 'include_all');
    if (missing.length) {
      res.status(400).json({
        error: `Metabase question ${questionId} (${view}) is missing variable${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`,
        detail: `Open https://arena-club.metabaseapp.com/question/${questionId}, paste the latest SQL, and make sure ${missing.map((m) => '{{' + m + '}}').join(', ')} ${missing.length > 1 ? 'are Text variables' : 'is a Text variable'}.`,
      });
      return;
    }
  }

  const parameters = wanted
    .filter((tag) => !have || !have.size || have.has(tag))   // include_all is skipped if the question doesn't have it yet
    .map((tag) => ({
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
      body: new URLSearchParams({ parameters: JSON.stringify(parameters) }).toString(),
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

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ rows });
  } catch (err) {
    res.status(500).json({ error: 'Request to Metabase failed', detail: String(err) });
  }
};
