import { createHash, randomBytes } from 'node:crypto';

import { conflict, HttpError, notFound } from '../http/errors.js';
import { dummyVerify, hashPassword, verifyPassword } from './passwords.js';

const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;
const MAX_TRACKED = 10_000;

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

export function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    active: Boolean(row.active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createAuth({ db, clock, audit, sessionTtlMinutes }) {
  const failures = new Map();
  const iso = () => new Date(clock.now()).toISOString();

  const findByUsername = db.prepare('SELECT * FROM staff_users WHERE username = ?');
  const findById = db.prepare('SELECT * FROM staff_users WHERE id = ?');

  function lockedUntil(key) {
    const entry = failures.get(key);
    if (!entry) return null;
    if (entry.lockedUntil && entry.lockedUntil > clock.now()) return entry.lockedUntil;
    if (entry.lockedUntil && entry.lockedUntil <= clock.now()) failures.delete(key);
    return null;
  }

  // Bounded memory: drop expired locks first, then the oldest entries.
  function prune() {
    if (failures.size < MAX_TRACKED) return;
    for (const [key, entry] of failures) {
      if (entry.lockedUntil && entry.lockedUntil <= clock.now()) failures.delete(key);
    }
    for (const key of failures.keys()) {
      if (failures.size < MAX_TRACKED) break;
      failures.delete(key);
    }
  }

  function registerFailure(key) {
    if (!failures.has(key)) prune();
    const entry = failures.get(key) ?? { count: 0, lockedUntil: null };
    entry.count += 1;
    if (entry.count >= MAX_FAILURES) entry.lockedUntil = clock.now() + LOCK_MS;
    failures.set(key, entry);
  }

  async function createUser({ username, displayName, password, role }, actorId = null) {
    if (findByUsername.get(username)) throw conflict('El nombre de usuario ya existe.');
    const now = iso();
    const passwordHash = await hashPassword(password);
    const result = db
      .prepare(
        `INSERT INTO staff_users (username, display_name, password_hash, role, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(username, displayName, passwordHash, role, now, now);
    const user = findById.get(result.lastInsertRowid);
    audit.record('user.create', {
      staffId: actorId,
      targetType: 'staff_user',
      targetId: user.id,
      detail: { role },
    });
    return publicUser(user);
  }

  return {
    createUser,

    async ensureBootstrapAdmin({ username, password, displayName }) {
      if (!username) return null;
      const count = db.prepare('SELECT COUNT(*) AS n FROM staff_users').get().n;
      if (count > 0) return null;
      return createUser({ username, password, displayName, role: 'admin' });
    },

    // Failures are counted per username and client address, so failed attempts from one
    // address cannot lock a ranger out of the dashboard from everywhere else.
    async login(username, password, { clientId = 'desconocido' } = {}) {
      const key = `${username.toLowerCase()}|${clientId}`;
      const locked = lockedUntil(key);
      if (locked) {
        const error = new HttpError(
          429,
          'cuenta_bloqueada',
          'Demasiados intentos fallidos. Intenta de nuevo más tarde.',
        );
        error.headers = { 'Retry-After': String(Math.ceil((locked - clock.now()) / 1000)) };
        throw error;
      }
      const user = findByUsername.get(username);
      const valid = user
        ? await verifyPassword(password, user.password_hash)
        : await dummyVerify(password);
      if (!valid || !user.active) {
        registerFailure(key);
        audit.record('auth.login_failed', { staffId: user?.id ?? null });
        throw new HttpError(401, 'credenciales_invalidas', 'Usuario o contraseña incorrectos.');
      }
      failures.delete(key);
      const token = randomBytes(32).toString('base64url');
      const now = clock.now();
      const expiresAt = new Date(now + sessionTtlMinutes * 60_000).toISOString();
      db.prepare(
        `INSERT INTO staff_sessions (token_hash, user_id, created_at, expires_at, last_used_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        hashToken(token),
        user.id,
        new Date(now).toISOString(),
        expiresAt,
        new Date(now).toISOString(),
      );
      audit.record('auth.login', { staffId: user.id });
      return { token, expiresAt, user: publicUser(user) };
    },

    // Returns the session and user, or null if the token is unknown, expired, or revoked.
    authenticate(token) {
      if (!token) return null;
      const tokenHash = hashToken(token);
      const row = db
        .prepare(
          `SELECT s.token_hash, s.expires_at, s.revoked_at, u.*
           FROM staff_sessions s JOIN staff_users u ON u.id = s.user_id
           WHERE s.token_hash = ?`,
        )
        .get(tokenHash);
      if (!row || row.revoked_at || !row.active) return null;
      if (Date.parse(row.expires_at) <= clock.now()) return null;
      db.prepare('UPDATE staff_sessions SET last_used_at = ? WHERE token_hash = ?').run(
        iso(),
        tokenHash,
      );
      return { tokenHash, expiresAt: row.expires_at, user: publicUser(row) };
    },

    logout(session) {
      db.prepare('UPDATE staff_sessions SET revoked_at = ? WHERE token_hash = ?').run(
        iso(),
        session.tokenHash,
      );
      audit.record('auth.logout', { staffId: session.user.id });
    },

    revokeUserSessions(userId) {
      return db
        .prepare(
          'UPDATE staff_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
        )
        .run(iso(), userId).changes;
    },

    listUsers() {
      return db.prepare('SELECT * FROM staff_users ORDER BY id').all().map(publicUser);
    },

    async updateUser(id, changes, actorId) {
      const user = findById.get(id);
      if (!user) throw notFound('Usuario no encontrado.');
      const fields = [];
      const values = [];
      if (changes.displayName !== undefined) {
        fields.push('display_name = ?');
        values.push(changes.displayName);
      }
      if (changes.role !== undefined) {
        fields.push('role = ?');
        values.push(changes.role);
      }
      if (changes.active !== undefined) {
        fields.push('active = ?');
        values.push(changes.active ? 1 : 0);
      }
      if (changes.password !== undefined) {
        fields.push('password_hash = ?');
        values.push(await hashPassword(changes.password));
      }
      if (fields.length === 0) return publicUser(user);
      if (
        user.role === 'admin' &&
        user.active &&
        (changes.role === 'ranger' || changes.active === false)
      ) {
        const admins = db
          .prepare("SELECT COUNT(*) AS n FROM staff_users WHERE role = 'admin' AND active = 1")
          .get().n;
        if (admins <= 1) throw conflict('Debe existir al menos un administrador activo.');
      }
      fields.push('updated_at = ?');
      values.push(iso());
      db.prepare(`UPDATE staff_users SET ${fields.join(', ')} WHERE id = ?`).run(...values, id);
      // Deactivation, role change, or a new password invalidates existing sessions (C04).
      if (
        changes.active === false ||
        changes.role !== undefined ||
        changes.password !== undefined
      ) {
        this.revokeUserSessions(id);
      }
      audit.record('user.update', {
        staffId: actorId,
        targetType: 'staff_user',
        targetId: id,
        detail: {
          fields: Object.keys(changes).filter(
            (key) => changes[key] !== undefined && key !== 'password',
          ),
          passwordChanged: changes.password !== undefined,
        },
      });
      return publicUser(findById.get(id));
    },

    purgeExpiredSessions() {
      return db
        .prepare('DELETE FROM staff_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL')
        .run(iso()).changes;
    },
  };
}
