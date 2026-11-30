import { Router } from 'express';

import { requireStaff } from '../http/auth.js';
import { badRequest, notFound } from '../http/errors.js';
import { requireJson } from '../http/middleware.js';
import { Validator } from '../http/validation.js';
import { PASSWORD_MIN_LENGTH } from '../services/passwords.js';
import { COMMANDS, DEVICE_ID_PATTERN } from '../services/ttn.js';

const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,64}$/;

function userId(req) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw notFound('Usuario no encontrado.');
  return id;
}

function deviceId(value) {
  if (typeof value !== 'string' || !DEVICE_ID_PATTERN.test(value)) {
    throw badRequest('Identificador de baliza inválido.', [
      { field: 'deviceId', message: 'Usa 3 a 36 letras minúsculas, números o guiones.' },
    ]);
  }
  return value;
}

export async function sendDownlink({ services, staffId, device, body }) {
  const v = new Validator(body);
  const command = v.oneOf('command', Object.keys(COMMANDS));
  v.assert();
  const value = body.value;
  const problem = COMMANDS[command].validate(value);
  if (problem) throw badRequest(problem, [{ field: 'value', message: problem }]);
  if (body.confirmed !== undefined && typeof body.confirmed !== 'boolean') {
    throw badRequest('confirmed debe ser booleano.');
  }
  if (!services.beacons.get(device)) throw notFound('Baliza no registrada.');
  const hex = COMMANDS[command].encode(value);
  const result = await services.ttn.push(device, {
    fPort: services.config.ttn.commandPort,
    payload: Buffer.from(hex, 'hex'),
    confirmed: body.confirmed ?? true,
  });
  services.audit.record('beacon.downlink', {
    staffId,
    targetType: 'beacon',
    targetId: device,
    detail: { command, queued: result.queued },
  });
  return { status: result.queued ? 202 : 502, body: { queued: result.queued, command, hex } };
}

export function adminRoutes({ services }) {
  const router = Router();
  const { auth, audit, beacons, retention } = services;
  router.use(requireStaff(auth, ['admin']));

  router.get('/users', (req, res) => res.json({ users: auth.listUsers() }));

  router.post('/users', requireJson, async (req, res) => {
    const v = new Validator(req.body);
    const username = v.string('username', { required: true, pattern: USERNAME_PATTERN, max: 64 });
    const displayName = v.string('displayName', { required: true, max: 80 });
    const password = v.string('password', {
      required: true,
      min: PASSWORD_MIN_LENGTH,
      max: 200,
      trim: false,
    });
    const role = v.oneOf('role', ['ranger', 'admin']);
    v.assert();
    const user = await auth.createUser({ username, displayName, password, role }, req.staff.id);
    res.status(201).json({ user });
  });

  router.patch('/users/:id', requireJson, async (req, res) => {
    const id = userId(req);
    const v = new Validator(req.body);
    const displayName = v.string('displayName', { max: 80 });
    const role = v.oneOf('role', ['ranger', 'admin'], { required: false });
    const password = v.string('password', { min: PASSWORD_MIN_LENGTH, max: 200, trim: false });
    if (req.body?.active !== undefined && typeof req.body.active !== 'boolean') {
      v.fail('active', 'Debe ser booleano.');
    }
    v.assert();
    const user = await auth.updateUser(
      id,
      { displayName, role, password, active: req.body.active },
      req.staff.id,
    );
    res.json({ user });
  });

  router.post('/users/:id/revoke-sessions', (req, res) => {
    const id = userId(req);
    const revoked = auth.revokeUserSessions(id);
    audit.record('user.revoke_sessions', {
      staffId: req.staff.id,
      targetType: 'staff_user',
      targetId: id,
      detail: { revoked },
    });
    res.json({ revoked });
  });

  router.get('/beacons', (req, res) => res.json({ beacons: beacons.list() }));

  router.post('/beacons', requireJson, (req, res) => {
    const device = deviceId(req.body?.deviceId);
    const v = new Validator(req.body);
    const name = v.string('name', { required: true, max: 80 });
    v.assert();
    const beacon = beacons.register({ deviceId: device, name });
    audit.record('beacon.register', {
      staffId: req.staff.id,
      targetType: 'beacon',
      targetId: device,
    });
    res.status(201).json({ beacon });
  });

  router.patch('/beacons/:deviceId', requireJson, (req, res) => {
    const device = deviceId(req.params.deviceId);
    const v = new Validator(req.body);
    const name = v.string('name', { max: 80 });
    if (req.body?.active !== undefined && typeof req.body.active !== 'boolean') {
      v.fail('active', 'Debe ser booleano.');
    }
    v.assert();
    const beacon = beacons.update(device, { name, active: req.body.active });
    audit.record('beacon.update', {
      staffId: req.staff.id,
      targetType: 'beacon',
      targetId: device,
    });
    res.json({ beacon });
  });

  router.post('/beacons/:deviceId/downlink', requireJson, async (req, res) => {
    const result = await sendDownlink({
      services,
      staffId: req.staff.id,
      device: deviceId(req.params.deviceId),
      body: req.body,
    });
    res.status(result.status).json(result.body);
  });

  router.get('/audit', (req, res) => {
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    const before = req.query.before === undefined ? undefined : Number(req.query.before);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw badRequest('limit debe ser un entero de 1 a 500.');
    }
    if (before !== undefined && (!Number.isInteger(before) || before < 1)) {
      throw badRequest('before debe ser un identificador positivo.');
    }
    res.json({ entries: audit.list({ limit, before }) });
  });

  router.post('/retention/run', (req, res) => {
    res.json(retention.run(req.staff.id));
  });

  return router;
}

// Backwards-compatible route from the first server version, now restricted to admins.
export function legacyDownlinkRoute({ services }) {
  const router = Router();
  router.post(
    '/downlink',
    requireStaff(services.auth, ['admin']),
    requireJson,
    async (req, res) => {
      const result = await sendDownlink({
        services,
        staffId: req.staff.id,
        device: deviceId(req.body?.devId),
        body: req.body,
      });
      res.status(result.status).json(result.body);
    },
  );
  return router;
}
