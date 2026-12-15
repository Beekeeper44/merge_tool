// Sign in / out / change password. GET → { enabled, user }
const A = require('./_auth');
const body = (req) => { let b = req.body || {}; if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } } return b; };
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!A.enabled()) return res.status(200).json({ enabled: false, user: null });
  try {
    const q = await A.usersReady();
    if (req.method === 'GET') return res.status(200).json({ enabled: true, user: await A.currentUser(req) });
    if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST' });
    const b = body(req), action = b.action;
    if (action === 'logout') { A.setCookie(res, '', 0); return res.status(200).json({ ok: true }); }
    if (action === 'login') {
      const email = String(b.email || '').toLowerCase().trim();
      const [u] = await q`SELECT email, name, role, active, password_hash, token_ver FROM users WHERE email = ${email}`;
      if (!u || !u.active || !A.checkPw(b.password || '', u.password_hash)) {
        await new Promise((r) => setTimeout(r, 400));   // slow down guessing
        return res.status(401).json({ error: u && !u.active ? 'This account is turned off — ask an admin' : 'Wrong email or password' });
      }
      await q`UPDATE users SET last_login = now() WHERE email = ${email}`;
      A.setCookie(res, A.sign(u.email, u.token_ver), A.MAX_AGE);
      return res.status(200).json({ ok: true, user: { email: u.email, name: u.name, role: u.role } });
    }
    if (action === 'password') {
      const me = await A.currentUser(req); if (!me) return res.status(401).json({ error: 'Sign in required' });
      const [u] = await q`SELECT password_hash, token_ver FROM users WHERE email = ${me.email}`;
      if (!A.checkPw(b.current || '', u.password_hash)) return res.status(401).json({ error: 'Current password is wrong' });
      if (String(b.next || '').length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });
      const [r] = await q`UPDATE users SET password_hash = ${A.hashPw(b.next)}, token_ver = token_ver + 1 WHERE email = ${me.email} RETURNING token_ver`;
      A.setCookie(res, A.sign(me.email, r.token_ver), A.MAX_AGE);   // other devices are signed out
      return res.status(200).json({ ok: true });
    }
    res.status(400).json({ error: 'Unknown action' });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
};
