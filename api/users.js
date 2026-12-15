// Users tab (admins only). GET → list. POST { action: add | update | reset | delete, ... }
const A = require('./_auth');
const body = (req) => { let b = req.body || {}; if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } } return b; };
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!A.enabled()) return res.status(200).json({ enabled: false, users: [] });
  const me = await A.requireUser(req, res, { admin: true }); if (!me) return;
  try {
    const q = await A.usersReady();
    if (req.method === 'GET') {
      const users = await q`SELECT email, name, role, active, created_at, last_login FROM users ORDER BY role, name`;
      return res.status(200).json({ enabled: true, users });
    }
    const b = body(req), email = String(b.email || '').toLowerCase().trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email' });
    const role = b.role === 'admin' ? 'admin' : 'member';
    if (b.action === 'add') {
      const pw = String(b.password || '') || A.defaultPw(b.name, email);
      const r = await q`INSERT INTO users (email, name, role, password_hash) VALUES (${email}, ${String(b.name || '').trim() || null}, ${role}, ${A.hashPw(pw)}) ON CONFLICT DO NOTHING RETURNING email`;
      if (!r.length) return res.status(409).json({ error: 'That email already has an account' });
      return res.status(200).json({ ok: true, password: pw });
    }
    if (email === me.email && (b.action === 'delete' || b.active === false || (b.action === 'update' && b.role && role !== 'admin')))
      return res.status(400).json({ error: "You can't remove, turn off or demote yourself" });
    if (b.action === 'update') {
      await q`UPDATE users SET name = COALESCE(${b.name ?? null}, name), role = COALESCE(${b.role ? role : null}, role),
        active = COALESCE(${typeof b.active === 'boolean' ? b.active : null}, active),
        token_ver = token_ver + CASE WHEN ${b.active === false || !!b.role} THEN 1 ELSE 0 END WHERE email = ${email}`;
      return res.status(200).json({ ok: true });
    }
    if (b.action === 'reset') {
      const [u] = await q`SELECT name FROM users WHERE email = ${email}`; if (!u) return res.status(404).json({ error: 'No such user' });
      const pw = String(b.password || '') || A.defaultPw(u.name, email);
      await q`UPDATE users SET password_hash = ${A.hashPw(pw)}, token_ver = token_ver + 1 WHERE email = ${email}`;
      return res.status(200).json({ ok: true, password: pw });
    }
    if (b.action === 'delete') { await q`DELETE FROM users WHERE email = ${email}`; return res.status(200).json({ ok: true }); }
    res.status(400).json({ error: 'Unknown action' });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
};
