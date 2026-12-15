// Super admin check for manual merges and block overrides.
// Env: SUPER_ADMIN_PIN (required to unlock super admin in the live app)
const A = require('./_auth');
module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return; }   // GET 405 = "live app" probe
  const me = await A.requireUser(req, res); if (!me) return;
  if (me.role === 'admin') { res.status(200).json({ superAdmin: true, via: 'account' }); return; }
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  const pin = String((body && body.pin) || '');
  const expected = process.env.SUPER_ADMIN_PIN;
  if (!expected) { res.status(403).json({ error: 'Admins only' }); return; }
  if (pin.length && pin === expected) { res.status(200).json({ superAdmin: true }); return; }
  res.status(401).json({ superAdmin: false, error: 'Wrong PIN' });
};
