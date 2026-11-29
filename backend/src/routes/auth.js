import { Router } from 'express';

import { requireStaff } from '../http/auth.js';
import { requireJson } from '../http/middleware.js';
import { clientBucket } from '../http/clientAddress.js';
import { Validator } from '../http/validation.js';

export { clientBucket };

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
