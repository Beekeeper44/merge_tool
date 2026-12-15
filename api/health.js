const A = require('./_auth');
// Merge — connection check. Open https://<your-app>.vercel.app/api/health
// Shows: env vars set, Metabase reachable, each question's variables, and a test run per question.
const NEED = {
  sets:      ['category', 'set_contains', 'set_id', 'year', 'include_all'],
  inserts:   ['category', 'sets', 'set_contains', 'set_id', 'insert_id', 'insert_contains', 'include_all'],
  players:   ['category', 'sets', 'set_contains', 'set_id', 'insert_id', 'insert_contains', 'player_name', 'include_all'],
  parallels: ['category', 'sets', 'set_contains', 'set_id', 'insert_id', 'insert_contains', 'player_name', 'parallel_contains', 'include_all'],
};
const TEST = { sets: 'PKMN SWSH 2021', inserts: 'PKMN SWSH 2021', players: 'PKMN SWSH 2021', parallels: 'PKMN SWSH 2021' };

const { cardVars } = require('./metabase.js');

module.exports = async (req, res) => {
  const me = await A.requireUser(req, res); if (!me) return;
  const host = (process.env.METABASE_HOST || 'https://arena-club.metabaseapp.com').replace(/\/+$/, '');
  const key = process.env.METABASE_API_KEY;
  const ids = {
    sets: process.env.SETS_QUESTION_ID || '49567', inserts: process.env.INSERTS_QUESTION_ID || '49568',
    players: process.env.PLAYERS_QUESTION_ID || '49569', parallels: process.env.PARALLELS_QUESTION_ID || '49570',
  };
  const out = {
    env: { METABASE_HOST: host, METABASE_API_KEY: key ? `set (${key.length} chars)` : 'MISSING', SUPER_ADMIN_PIN: process.env.SUPER_ADMIN_PIN ? 'set' : 'MISSING', question_ids: ids },
    metabase: null, questions: {},
  };
  res.setHeader('Cache-Control', 'no-store');
  if (!key) { out.fix = 'Add METABASE_API_KEY in Vercel → Settings → Environment Variables, then redeploy.'; return res.status(200).json(out); }

  try {
    const r = await fetch(`${host}/api/user/current`, { headers: { 'x-api-key': key } });
    out.metabase = r.ok ? 'OK — API key accepted' : `HTTP ${r.status} — ${r.status === 401 ? 'API key rejected (wrong or deleted key)' : (await r.text()).slice(0, 200)}`;
  } catch (e) { out.metabase = 'Cannot reach ' + host + ': ' + e; }

  await Promise.all(Object.entries(ids).map(async ([view, id]) => {
    const q = { id, url: `${host}/question/${id}` };
    out.questions[view] = q;
    try {
      const r = await fetch(`${host}/api/card/${id}`, { headers: { 'x-api-key': key } });
      if (!r.ok) { q.read = `HTTP ${r.status} — ${r.status === 403 ? 'API key group cannot view this question’s collection' : r.status === 404 ? 'question not found' : 'error'}`; return; }
      const card = await r.json();
      const v = cardVars(card);
      q.name = card.name;
      q.variables = [...v.names];
      q.missing = NEED[view].filter((t) => !v.names.has(t));
      const params = v.names.has('set_id') ? [{ ...(v.ids.set_id ? { id: v.ids.set_id } : {}), type: 'category', target: ['variable', ['template-tag', 'set_id']], value: TEST[view] }] : [];
      const t0 = Date.now();
      const run = await fetch(`${host}/api/card/${id}/query/json`, {
        method: 'POST', headers: { 'x-api-key': key, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ parameters: JSON.stringify(params), format_rows: 'false' }).toString(),
      });
      const text = await run.text();
      q.test = `set_id=${TEST[view]} → HTTP ${run.status} in ${Date.now() - t0} ms`;
      let rows; try { rows = JSON.parse(text); } catch { q.test += ' — not JSON: ' + text.slice(0, 200); return; }
      if (Array.isArray(rows)) { q.rows = rows.length; q.columns = rows[0] ? Object.keys(rows[0]).slice(0, 30) : []; }
      else q.test += ' — ' + String(rows.error || JSON.stringify(rows)).slice(0, 300);
    } catch (e) { q.read = 'error: ' + e; }
  }));
  res.status(200).json(out);
};
