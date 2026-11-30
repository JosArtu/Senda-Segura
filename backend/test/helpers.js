import { randomUUID } from 'node:crypto';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';

export const ADMIN = { username: 'admin.prueba', password: 'clave-admin-segura-123' };
export const RANGER = { username: 'guarda.prueba', password: 'clave-guarda-segura-123' };

export function createClock(start = Date.parse('2026-11-20T15:00:00.000Z')) {
  return {
    t: start,
    now() {
      return this.t;
    },
    advance(ms) {
      this.t += ms;
    },
  };
}

// Starts the API on an ephemeral port with an in-memory database.
export async function startServer({
  env = {},
  fetchImpl,
  clock = createClock(),
  heartbeatMs,
} = {}) {
  const config = loadConfig({ LOG_REQUESTS: 'false', MAPS_DIR: './no-existe', ...env });
  const db = openDatabase(':memory:');
  const { app, services } = createApp({
    config,
    db,
    clock,
    fetchImpl: fetchImpl ?? (async () => new Response(null, { status: 500 })),
    heartbeatMs,
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(method, path, { body, token, headers = {}, raw } = {}) {
    const init = { method, headers: { ...headers } };
    if (token) init.headers.Authorization = `Bearer ${token}`;
    if (raw !== undefined) {
      init.body = raw;
    } else if (body !== undefined) {
      init.headers['Content-Type'] ??= 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetch(base + path, init);
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: response.status, headers: response.headers, body: json, text };
  }

  async function createStaff(user, role) {
    await services.auth.createUser({
      username: user.username,
      displayName: role === 'admin' ? 'Admin Prueba' : 'Guarda Prueba',
      password: user.password,
      role,
    });
  }

  async function login(user) {
    const response = await request('POST', '/api/auth/login', { body: user });
    if (response.status !== 200)
      throw new Error(`Login falló: ${response.status} ${response.text}`);
    return response.body.token;
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }

  return { base, request, services, clock, db, config, createStaff, login, close };
}

// Fictional alert in Bosque La Primavera. Override any field per test.
export function sampleAlert(clock, overrides = {}) {
  return {
    id: randomUUID(),
    category: 'injury',
    createdAt: new Date(clock.now() - 60_000).toISOString(),
    location: { latitude: 20.6512, longitude: -103.5436, accuracyMeters: 8 },
    profile: { name: 'Visitante Ficticio', phone: '3300000001' },
    ...overrides,
  };
}

export function sampleTrailEvent(overrides = {}) {
  return {
    id: randomUUID(),
    category: 'fallen-tree',
    description: 'Rama grande sobre el sendero.',
    point: { x: 170, y: 155, label: 'Tu ubicación' },
    ...overrides,
  };
}

// Collects Server-Sent Events from a streaming fetch response.
export async function openStream(base, token) {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/staff/incidents/stream`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  const events = [];
  const waiters = [];
  let buffer = '';
  let ended = false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  const notify = () => {
    for (const waiter of [...waiters]) waiter();
  };

  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const chunk = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const type = /^event: (.+)$/m.exec(chunk)?.[1];
          const data = /^data: (.+)$/m.exec(chunk)?.[1];
          if (type) events.push({ type, data: data ? JSON.parse(data) : null });
        }
        notify();
      }
    } catch {
      // Aborted by the test.
    }
    ended = true;
    notify();
  })();

  function waitFor(predicate, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const check = () => {
        const found = events.find(predicate);
        if (found) {
          cleanup();
          resolve(found);
        } else if (ended) {
          cleanup();
          reject(new Error('El stream terminó sin el evento esperado.'));
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Tiempo agotado esperando un evento.'));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        const position = waiters.indexOf(check);
        if (position !== -1) waiters.splice(position, 1);
      };
      waiters.push(check);
      check();
    });
  }

  return {
    response,
    events,
    waitFor,
    isEnded: () => ended,
    close: () => controller.abort(),
  };
}
