// Neon Postgres — shared store for the merge log and review marks.
// Env: DATABASE_URL (set by Vercel's Neon integration; POSTGRES_URL also works). Without it the app keeps using the browser only.
let sqlFn = null, ready = null;
const url = () => String(process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.NEON_DATABASE_URL || '').trim();
function sql() {
  if (!url()) return null;
  if (!sqlFn) { const { neon } = require('@neondatabase/serverless'); sqlFn = neon(url()); }
  return sqlFn;
}
async function init() {
  const q = sql(); if (!q) return null;
  if (!ready) ready = (async () => {
    await q`CREATE TABLE IF NOT EXISTS merges (
      qid text PRIMARY KEY, type text NOT NULL, status text NOT NULL DEFAULT 'queued',
      from_id text, from_name text, from_cards int, into_id text, into_name text, into_cards int,
      scope text, admin_url text, via_api boolean DEFAULT false, manual boolean DEFAULT false, override boolean DEFAULT false,
      note text, error text, run_by text, created_at timestamptz DEFAULT now(), done_at timestamptz, updated_at timestamptz DEFAULT now(), data jsonb)`;
    await q`CREATE INDEX IF NOT EXISTS merges_status_idx ON merges (status)`;
    await q`CREATE TABLE IF NOT EXISTS reviews (key text PRIMARY KEY, value text, updated_at timestamptz DEFAULT now())`;
    await q`CREATE TABLE IF NOT EXISTS admin_runs (id bigserial PRIMARY KEY, at timestamptz DEFAULT now(), qid text, type text,
      from_id text, into_id text, ok boolean, steps jsonb, error text)`;
    await q`ALTER TABLE admin_runs ADD COLUMN IF NOT EXISTS run_by text`;
    await q`ALTER TABLE merges ADD COLUMN IF NOT EXISTS run_by text`;
  })().catch((e) => { ready = null; throw e; });
  await ready;
  return q;
}
const ts = (x) => (x ? new Date(x).toISOString() : null);
async function upsertMerges(q, list) {
  for (const m of list) {
    if (!m || !m.qid || m.demo) continue;
    await q`INSERT INTO merges (qid, type, status, from_id, from_name, from_cards, into_id, into_name, into_cards, scope, admin_url, via_api, manual, override, note, error, run_by, created_at, done_at, updated_at, data)
      VALUES (${m.qid}, ${m.type}, ${m.status || 'queued'}, ${m.fromId || null}, ${m.fromName || null}, ${Number(m.fromCards) || 0}, ${m.intoId || null}, ${m.intoName || null}, ${Number(m.intoCards) || 0},
        ${m.scope || null}, ${m.adminUrl || null}, ${!!m.viaApi}, ${!!m.manual}, ${!!m.override}, ${m.note || null}, ${m.error || null}, ${m.runBy || null}, ${ts(m.at) || new Date().toISOString()}, ${ts(m.doneAt)}, now(), ${JSON.stringify(m)})
      ON CONFLICT (qid) DO UPDATE SET status = EXCLUDED.status, error = EXCLUDED.error, note = EXCLUDED.note,
        via_api = merges.via_api OR EXCLUDED.via_api, run_by = COALESCE(merges.run_by, EXCLUDED.run_by), done_at = COALESCE(EXCLUDED.done_at, merges.done_at),
        from_name = COALESCE(EXCLUDED.from_name, merges.from_name), into_name = COALESCE(EXCLUDED.into_name, merges.into_name),
        from_cards = EXCLUDED.from_cards, into_cards = EXCLUDED.into_cards, data = EXCLUDED.data, updated_at = now()
      WHERE NOT (merges.status = 'done' AND merges.via_api)`;   // a merge done in admin is never rolled back by a stale browser
  }
}
module.exports = { sql, init, upsertMerges, enabled: () => !!url() };
