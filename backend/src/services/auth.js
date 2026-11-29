import { createHash, randomBytes } from 'node:crypto';

import { conflict, HttpError, notFound } from '../http/errors.js';
import { dummyVerify, hashPassword, verifyPassword } from './passwords.js';

// Per client (username + address): 5 failures lock that client for 15 minutes.
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;
// Per account, across all addresses: past this many failures in the window, any client
// that has already failed for the account is refused, so distributed guessing is bounded.
// Clients with no failure (for example the ranger's own device) can still sign in.
const ACCOUNT_FAILURES = 50;
const MAX_TRACKED_CLIENTS = 50_000;
// One client may hold at most this many username entries, so trying many invented
// usernames cannot fill the tracker and push out everyone else.
const MAX_ENTRIES_PER_CLIENT = 20;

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

export function createAuth({
  db,
  clock,
  audit,
  sessionTtlMinutes,
  maxTrackedClients = MAX_TRACKED_CLIENTS,
  accountFailureLimit = ACCOUNT_FAILURES,
  maxEntriesPerClient = MAX_ENTRIES_PER_CLIENT,
}) {
  const failures = new Map();
  const entriesPerClient = new Map();
  // Keyed by user id, so only existing accounts are tracked and the map stays small.
  const accountFailures = new Map();
  const iso = () => new Date(clock.now()).toISOString();

  const findByUsername = db.prepare('SELECT * FROM staff_users WHERE username = ?');
  const findById = db.prepare('SELECT * FROM staff_users WHERE id = ?');

  function track(key, entry) {
    if (!failures.has(key)) {
      entriesPerClient.set(entry.clientId, (entriesPerClient.get(entry.clientId) ?? 0) + 1);
    }
    failures.set(key, entry);
  }

  function forget(key) {
    const entry = failures.get(key);
    if (!entry) return;
    failures.delete(key);
    const remaining = (entriesPerClient.get(entry.clientId) ?? 1) - 1;
    if (remaining > 0) entriesPerClient.set(entry.clientId, remaining);
    else entriesPerClient.delete(entry.clientId);
  }

  const expired = (entry) =>
    entry.lockedUntil ? entry.lockedUntil <= clock.now() : entry.since + LOCK_MS <= clock.now();

  function clientEntry(key) {
    const entry = failures.get(key);
    if (entry && expired(entry)) {
      forget(key);
      return undefined;
    }
    return entry;
  }

  function accountEntry(userId) {
    const entry = accountFailures.get(userId);
    if (entry && entry.since + LOCK_MS <= clock.now()) {
      accountFailures.delete(userId);
      return undefined;
    }
    return entry;
  }

  // Bounded memory that never forgets an active lock: drop expired entries, then the
  // oldest unlocked ones. Returns false when only active locks remain.
  function makeRoom() {
    if (failures.size < maxTrackedClients) return true;
    for (const [key, entry] of failures) if (expired(entry)) forget(key);
    for (const [key, entry] of failures) {
      if (failures.size < maxTrackedClients) break;
      if (!entry.lockedUntil) forget(key);
    }
    return failures.size < maxTrackedClients;
  }

  // Counted before the password check, which is asynchronous: concurrent attempts from one
  // client each see the previous ones, so a burst cannot slip past the limit. A successful
  // login clears the entry.
  function registerAttempt(key, clientId, entry) {
    const current = entry ?? { count: 0, lockedUntil: null, since: clock.now(), clientId };
    current.count += 1;
    if (current.count >= MAX_FAILURES) current.lockedUntil = clock.now() + LOCK_MS;
    track(key, current);
  }

  function registerAccountFailure(userId) {
    const account = accountEntry(userId) ?? { count: 0, since: clock.now() };
    account.count += 1;
    accountFailures.set(userId, account);
  }

  function lockedError(until, code = 'cuenta_bloqueada') {
    const error = new HttpError(
      429,
      code,
      'Demasiados intentos fallidos. Intenta de nuevo más tarde.',
    );
    error.headers = { 'Retry-After': String(Math.max(1, Math.ceil((until - clock.now()) / 1000))) };
    return error;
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
    // address cannot lock a ranger out of the dashboard from everywhere else. An account-wide
    // counter bounds guessing spread over many addresses.
    async login(username, password, { clientId = 'desconocido' } = {}) {
      const key = `${username.toLowerCase()}|${clientId}`;
      const entry = clientEntry(key);
      if (entry?.lockedUntil) throw lockedError(entry.lockedUntil);
      const user = findByUsername.get(username);
      const account = user ? accountEntry(user.id) : undefined;
      if (entry && account && account.count >= accountFailureLimit) {
        throw lockedError(account.since + LOCK_MS);
      }
      if (!entry && (entriesPerClient.get(clientId) ?? 0) >= maxEntriesPerClient) {
        throw lockedError(clock.now() + LOCK_MS, 'demasiados_intentos');
      }
      // Fail closed: an attempt that could not be counted is not allowed. With the per-client
      // cap and the /64 rate limit this needs thousands of distinct networks.
      if (!entry && !makeRoom()) throw lockedError(clock.now() + 60_000, 'servicio_ocupado');
      registerAttempt(key, clientId, entry);
      const valid = user
        ? await verifyPassword(password, user.password_hash)
        : await dummyVerify(password);
      if (!valid || !user.active) {
        if (user) registerAccountFailure(user.id);
        audit.record('auth.login_failed', { staffId: user?.id ?? null });
        throw new HttpError(401, 'credenciales_invalidas', 'Usuario o contraseña incorrectos.');
      }
      forget(key);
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
