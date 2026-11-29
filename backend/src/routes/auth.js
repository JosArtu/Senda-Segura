import { Router } from 'express';

import { requireStaff } from '../http/auth.js';
import { requireJson } from '../http/middleware.js';
import { Validator } from '../http/validation.js';

// One login-failure bucket per IPv4 address or per IPv6 /64, since a single IPv6 user
// usually controls a whole /64.
export function clientBucket(ip = '') {
  const address = ip.startsWith('::ffff:') && ip.includes('.') ? ip.slice(7) : ip;
  if (!address.includes(':')) return address || 'desconocido';
  const [head, tail = ''] = address.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = address.includes('::')
    ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    : left;
  return `${groups
    .slice(0, 4)
    .map((group) => parseInt(group || '0', 16).toString(16))
    .join(':')}::/64`;
}

export function authRoutes({ services, limiters }) {
  const router = Router();

  router.post('/login', limiters.login, requireJson, async (req, res) => {
    const v = new Validator(req.body);
    const username = v.string('username', { required: true, max: 64 });
    const password = v.string('password', { required: true, max: 200, trim: false });
    v.assert();
    const session = await services.auth.login(username, password, {
      clientId: clientBucket(req.ip),
    });
    res.json(session);
  });

  router.post('/logout', requireStaff(services.auth), (req, res) => {
    services.auth.logout(req.session);
    res.status(204).end();
  });

  router.get('/me', requireStaff(services.auth), (req, res) => {
    res.json({ user: req.staff, expiresAt: req.session.expiresAt });
  });

  return router;
}
