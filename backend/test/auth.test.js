import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import { ADMIN, RANGER, startServer } from './helpers.js';

describe('Autenticación del personal', () => {
  let api;
  beforeEach(async () => {
    api = await startServer();
    await api.createStaff(ADMIN, 'admin');
    await api.createStaff(RANGER, 'ranger');
  });
  afterEach(() => api.close());

  it('inicia sesión y devuelve el usuario sin el hash de contraseña', async () => {
    const response = await api.request('POST', '/api/auth/login', { body: RANGER });
    assert.equal(response.status, 200);
    assert.ok(response.body.token.length >= 40);
    assert.equal(response.body.user.role, 'ranger');
    assert.equal(response.text.includes('scrypt'), false);
    const me = await api.request('GET', '/api/auth/me', { token: response.body.token });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.username, RANGER.username);
  });

  it('guarda solo el hash del token de sesión', async () => {
    const token = await api.login(RANGER);
    const rows = api.db.prepare('SELECT token_hash FROM staff_sessions').all();
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].token_hash, token);
  });

  it('rechaza credenciales incorrectas con el mismo mensaje', async () => {
    const wrongPassword = await api.request('POST', '/api/auth/login', {
      body: { username: RANGER.username, password: 'incorrecta-123456' },
    });
    const unknownUser = await api.request('POST', '/api/auth/login', {
      body: { username: 'nadie', password: 'incorrecta-123456' },
    });
    assert.equal(wrongPassword.status, 401);
    assert.equal(unknownUser.status, 401);
    assert.equal(wrongPassword.body.error.message, unknownUser.body.error.message);
    const missing = await api.request('POST', '/api/auth/login', { body: { username: 'x' } });
    assert.equal(missing.status, 400);
  });

  it('bloquea la cuenta tras cinco intentos fallidos', async () => {
    for (let i = 0; i < 5; i += 1) {
      await api.request('POST', '/api/auth/login', {
        body: { username: RANGER.username, password: 'incorrecta-123456' },
      });
    }
    const locked = await api.request('POST', '/api/auth/login', { body: RANGER });
    assert.equal(locked.status, 429);
    assert.equal(locked.body.error.code, 'cuenta_bloqueada');
    api.clock.advance(16 * 60_000);
    const unlocked = await api.request('POST', '/api/auth/login', { body: RANGER });
    assert.equal(unlocked.status, 200);
  });

  it('el bloqueo desde una dirección no impide entrar desde otra', async () => {
    const { auth } = api.services;
    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(
        auth.login(RANGER.username, 'incorrecta-123456', { clientId: '203.0.113.9' }),
        { status: 401 },
      );
    }
    await assert.rejects(
      auth.login(RANGER.username, RANGER.password, { clientId: '203.0.113.9' }),
      {
        status: 429,
      },
    );
    const session = await auth.login(RANGER.username, RANGER.password, {
      clientId: '198.51.100.4',
    });
    assert.ok(session.token);
  });

  it('exige token y rechaza tokens inválidos', async () => {
    const none = await api.request('GET', '/api/staff/incidents');
    assert.equal(none.status, 401);
    assert.equal(none.headers.get('www-authenticate'), 'Bearer');
    const fake = await api.request('GET', '/api/staff/incidents', { token: 'x'.repeat(43) });
    assert.equal(fake.status, 401);
  });

  it('expira las sesiones según SESSION_TTL_MINUTES', async () => {
    const token = await api.login(RANGER);
    api.clock.advance(12 * 60 * 60_000 + 1);
    const response = await api.request('GET', '/api/auth/me', { token });
    assert.equal(response.status, 401);
  });

  it('revoca la sesión al cerrar sesión', async () => {
    const token = await api.login(RANGER);
    assert.equal((await api.request('POST', '/api/auth/logout', { token })).status, 204);
    assert.equal((await api.request('GET', '/api/auth/me', { token })).status, 401);
  });

  it('impide que un guardabosques use rutas de administración', async () => {
    const token = await api.login(RANGER);
    const response = await api.request('GET', '/api/admin/users', { token });
    assert.equal(response.status, 403);
  });

  it('desactivar a un usuario revoca sus sesiones e impide iniciar sesión', async () => {
    const adminToken = await api.login(ADMIN);
    const rangerToken = await api.login(RANGER);
    const ranger = api.services.auth.listUsers().find((user) => user.role === 'ranger');
    const update = await api.request('PATCH', `/api/admin/users/${ranger.id}`, {
      token: adminToken,
      body: { active: false },
    });
    assert.equal(update.status, 200);
    assert.equal(update.body.user.active, false);
    assert.equal((await api.request('GET', '/api/auth/me', { token: rangerToken })).status, 401);
    const relogin = await api.request('POST', '/api/auth/login', { body: RANGER });
    assert.equal(relogin.status, 401);
  });

  it('cambiar la contraseña revoca las sesiones anteriores', async () => {
    const adminToken = await api.login(ADMIN);
    const rangerToken = await api.login(RANGER);
    const ranger = api.services.auth.listUsers().find((user) => user.role === 'ranger');
    const update = await api.request('PATCH', `/api/admin/users/${ranger.id}`, {
      token: adminToken,
      body: { password: 'nueva-clave-segura-456' },
    });
    assert.equal(update.status, 200);
    assert.equal((await api.request('GET', '/api/auth/me', { token: rangerToken })).status, 401);
    const relogin = await api.request('POST', '/api/auth/login', {
      body: { username: RANGER.username, password: 'nueva-clave-segura-456' },
    });
    assert.equal(relogin.status, 200);
  });

  it('el administrador puede revocar todas las sesiones de un usuario', async () => {
    const adminToken = await api.login(ADMIN);
    const first = await api.login(RANGER);
    const second = await api.login(RANGER);
    const ranger = api.services.auth.listUsers().find((user) => user.role === 'ranger');
    const response = await api.request('POST', `/api/admin/users/${ranger.id}/revoke-sessions`, {
      token: adminToken,
    });
    assert.equal(response.body.revoked, 2);
    assert.equal((await api.request('GET', '/api/auth/me', { token: first })).status, 401);
    assert.equal((await api.request('GET', '/api/auth/me', { token: second })).status, 401);
  });
});

describe('Gestión de usuarios', () => {
  let api;
  let adminToken;
  before(async () => {
    api = await startServer();
    await api.createStaff(ADMIN, 'admin');
    adminToken = await api.login(ADMIN);
  });
  after(() => api.close());

  it('crea guardabosques y rechaza nombres repetidos', async () => {
    const body = {
      username: 'nuevo.guarda',
      displayName: 'Nuevo Guarda',
      password: 'clave-larga-segura-1',
      role: 'ranger',
    };
    const created = await api.request('POST', '/api/admin/users', { token: adminToken, body });
    assert.equal(created.status, 201);
    assert.equal(created.body.user.role, 'ranger');
    const repeated = await api.request('POST', '/api/admin/users', {
      token: adminToken,
      body: { ...body, username: 'NUEVO.GUARDA' },
    });
    assert.equal(repeated.status, 409);
    const list = await api.request('GET', '/api/admin/users', { token: adminToken });
    assert.equal(list.body.users.length, 2);
  });

  it('exige contraseñas de al menos 12 caracteres y un rol válido', async () => {
    const response = await api.request('POST', '/api/admin/users', {
      token: adminToken,
      body: { username: 'corto', displayName: 'Corto', password: 'corta', role: 'jefe' },
    });
    assert.equal(response.status, 400);
    const fields = response.body.error.details.map((detail) => detail.field);
    assert.ok(fields.includes('password'));
    assert.ok(fields.includes('role'));
  });

  it('impide desactivar o degradar al último administrador', async () => {
    const admin = api.services.auth.listUsers().find((user) => user.role === 'admin');
    const deactivate = await api.request('PATCH', `/api/admin/users/${admin.id}`, {
      token: adminToken,
      body: { active: false },
    });
    assert.equal(deactivate.status, 409);
    const demote = await api.request('PATCH', `/api/admin/users/${admin.id}`, {
      token: adminToken,
      body: { role: 'ranger' },
    });
    assert.equal(demote.status, 409);
  });

  it('responde 404 para usuarios inexistentes', async () => {
    const response = await api.request('PATCH', '/api/admin/users/999', {
      token: adminToken,
      body: { displayName: 'X' },
    });
    assert.equal(response.status, 404);
  });

  it('crea el administrador inicial solo si no hay usuarios', async () => {
    const fresh = await startServer();
    try {
      const created = await fresh.services.auth.ensureBootstrapAdmin({
        username: 'raiz',
        password: 'clave-inicial-segura-1',
        displayName: 'Raíz',
      });
      assert.equal(created.role, 'admin');
      const again = await fresh.services.auth.ensureBootstrapAdmin({
        username: 'otro',
        password: 'clave-inicial-segura-2',
        displayName: 'Otro',
      });
      assert.equal(again, null);
    } finally {
      await fresh.close();
    }
  });
});
