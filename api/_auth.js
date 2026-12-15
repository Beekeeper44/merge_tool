// Sign-in helpers (Neon users table + signed session cookie). Files starting with _ are not endpoints.
// Env: DATABASE_URL (required for sign-in), SESSION_SECRET (recommended), ADMIN_EMAIL / ADMIN_NAME / ADMIN_PASSWORD (first admin).
const crypto = require('crypto');
const db = require('./db');
const COOKIE = 'merge_session';
const MAX_AGE = 30 * 24 * 3600;   // 30 days
const secret = () => process.env.SESSION_SECRET
  || crypto.createHash('sha256').update('merge|' + (process.env.DATABASE_URL || process.env.POSTGRES_URL || '') + '|' + (process.env.METABASE_API_KEY || '')).digest('hex');
const enabled = () => db.enabled();

function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${crypto.scryptSync(String(pw), salt, 32).toString('hex')}`;
}
function checkPw(pw, stored) {
  const [k, salt, h] = String(stored || '').split('$');
  if (k !== 'scrypt' || !salt || !h) return false;
  const a = crypto.scryptSync(String(pw), salt, 32), b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const b64 = (s) => Buffer.from(s).toString('base64url');
function sign(email, ver) {
  const body = b64(JSON.stringify({ e: email, v: ver, x: Math.floor(Date.now() / 1000) + MAX_AGE }));
  return body + '.' + crypto.createHmac('sha256', secret()).update(body).digest('base64url');
}
function unsign(tok) {
  const [body, sig] = String(tok || '').split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  try { const d = JSON.parse(Buffer.from(body, 'base64url').toString()); return d.x > Date.now() / 1000 ? d : null; } catch { return null; }
}
function cookieOf(req, name) {
  const m = String(req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
}
function setCookie(res, val, maxAge) {
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(val)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`);
}
const firstName = (name, email) => (String(name || '').trim().split(/\s+/)[0] || String(email).split('@')[0].split(/[._-]/)[0] || 'user');
const defaultPw = (name, email) => { const f = firstName(name, email); return f.charAt(0).toUpperCase() + f.slice(1).toLowerCase() + '123'; };

let readyUsers = null;
async function usersReady() {
  const q = await db.init(); if (!q) return null;
  if (!readyUsers) readyUsers = (async () => {
    await q`CREATE TABLE IF NOT EXISTS users (email text PRIMARY KEY, name text, role text NOT NULL DEFAULT 'member',
      active boolean NOT NULL DEFAULT true, password_hash text, token_ver int NOT NULL DEFAULT 1,
      created_at timestamptz DEFAULT now(), last_login timestamptz)`;
    const [{ n }] = await q`SELECT COUNT(*)::int AS n FROM users`;
    if (!n) {   // first run: create the first admin
      const email = String(process.env.ADMIN_EMAIL || 'alan@arenaclub.com').toLowerCase().trim();
      const name = process.env.ADMIN_NAME || 'Alan Bailey';
      await q`INSERT INTO users (email, name, role, password_hash) VALUES (${email}, ${name}, 'admin', ${hashPw(process.env.ADMIN_PASSWORD || defaultPw(name, email))}) ON CONFLICT DO NOTHING`;
    }
  })().catch((e) => { readyUsers = null; throw e; });
  await readyUsers;
  return q;
}
async function currentUser(req) {
  if (!enabled()) return null;
  const t = unsign(cookieOf(req, COOKIE)); if (!t) return null;
  const q = await usersReady();
  const [u] = await q`SELECT email, name, role, active, token_ver FROM users WHERE email = ${t.e}`;
  if (!u || !u.active || u.token_ver !== t.v) return null;
  return { email: u.email, name: u.name, role: u.role };
}
// Use at the top of an endpoint. Sign-in is on only when the database is connected.
async function requireUser(req, res, { admin = false } = {}) {
  if (!enabled()) return { email: 'open', name: 'No sign-in', role: 'admin', open: true };
  let u = null;
  try { u = await currentUser(req); } catch (e) { res.status(500).json({ error: 'Sign-in check failed: ' + e.message }); return null; }
  if (!u) { res.status(401).json({ error: 'Sign in required', signIn: true }); return null; }
  if (admin && u.role !== 'admin') { res.status(403).json({ error: 'Admins only' }); return null; }
  return u;
}
module.exports = { enabled, hashPw, checkPw, sign, setCookie, currentUser, requireUser, usersReady, defaultPw, MAX_AGE };
