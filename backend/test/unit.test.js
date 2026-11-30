import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import { loadConfig } from '../src/config.js';
import { parseAlert } from '../src/services/alertInput.js';
import {
  decodeAlertPayload,
  encodeAckPayload,
  encodeAlertPayload,
  PayloadError,
} from '../src/services/loraPayload.js';
import { hashPassword, verifyPassword } from '../src/services/passwords.js';
import { parseSmsAlert, SmsFormatError } from '../src/services/smsParser.js';
import { COMMANDS } from '../src/services/ttn.js';

const KEY = 'a1'.repeat(32);
const NOW = Date.parse('2026-11-20T15:00:00.000Z');

function alert(overrides = {}) {
  return {
    id: randomUUID(),
    category: 'lost',
    createdAt: '2026-11-20T14:59:00.000Z',
    location: { latitude: 20.651234, longitude: -103.543612, accuracyMeters: 12 },
    profile: { phone: '523300000001' },
    ...overrides,
  };
}

describe('Formato LoRa', () => {
  it('codifica y decodifica una alerta completa en 40 bytes', () => {
    const original = alert();
    const payload = encodeAlertPayload(original);
    assert.equal(payload.length, 40);
    const decoded = decodeAlertPayload(payload);
    assert.deepEqual(decoded, {
      id: original.id,
      category: 'lost',
      createdAt: original.createdAt,
      location: original.location,
      profile: { phone: '523300000001' },
    });
  });

  it('representa la ausencia de GPS y de teléfono sin inventar valores', () => {
    const decoded = decodeAlertPayload(
      encodeAlertPayload(alert({ location: null, profile: null })),
    );
    assert.equal(decoded.location, null);
    assert.equal(decoded.profile, null);
  });

  it('conserva la precisión desconocida como null', () => {
    const original = alert({
      location: { latitude: 20.6, longitude: -103.5, accuracyMeters: null },
    });
    assert.equal(decodeAlertPayload(encodeAlertPayload(original)).location.accuracyMeters, null);
  });

  it('verifica la firma cuando se configura una clave', () => {
    const payload = encodeAlertPayload(alert(), { key: KEY });
    assert.equal(payload.length, 48);
    assert.ok(decodeAlertPayload(payload, { key: KEY }));
    const tampered = Buffer.from(payload);
    tampered[20] ^= 0x01;
    assert.throws(() => decodeAlertPayload(tampered, { key: KEY }), PayloadError);
    assert.throws(
      () => decodeAlertPayload(encodeAlertPayload(alert()), { key: KEY }),
      PayloadError,
    );
    assert.throws(() => decodeAlertPayload(payload, { key: 'b2'.repeat(32) }), PayloadError);
  });

  it('rechaza longitud, versión, categoría y BCD inválidos', () => {
    const payload = encodeAlertPayload(alert());
    assert.throws(() => decodeAlertPayload(payload.subarray(0, 39)), PayloadError);
    const badVersion = Buffer.from(payload);
    badVersion[0] = 2;
    assert.throws(() => decodeAlertPayload(badVersion), /Versión/);
    const badCategory = Buffer.from(payload);
    badCategory[17] = 9;
    assert.throws(() => decodeAlertPayload(badCategory), /Categoría/);
    const badPhone = Buffer.from(payload);
    badPhone[32] = 0xab;
    assert.throws(() => decodeAlertPayload(badPhone), /BCD/);
  });

  it('genera el acuse con la versión, el estado y el identificador', () => {
    const id = randomUUID();
    const ack = encodeAckPayload(id);
    assert.equal(ack.length, 18);
    assert.equal(ack[0], 1);
    assert.equal(ack[1], 1);
    assert.equal(ack.subarray(2).toString('hex'), id.replace(/-/g, ''));
  });
});

describe('Formato SMS', () => {
  const id = '1b4e28ba-2fa1-4d3b-9c2e-0a1b2c3d4e5f';

  it('interpreta una alerta con ubicación y precisión', () => {
    const parsed = parseSmsAlert(
      `SENDA1 ${id} injury 20.6512,-103.5436,8 1763650740`,
      '+52 33 0000 0001',
    );
    assert.deepEqual(parsed, {
      id,
      category: 'injury',
      createdAt: new Date(1763650740 * 1000).toISOString(),
      location: { latitude: 20.6512, longitude: -103.5436, accuracyMeters: 8 },
      profile: { phone: '+523300000001' },
    });
  });

  it('interpreta SINGPS como ubicación no disponible', () => {
    const parsed = parseSmsAlert(`senda1 ${id.toUpperCase()} LOST SINGPS 1763650740`);
    assert.equal(parsed.location, null);
    assert.equal(parsed.id, id);
    assert.equal(parsed.category, 'lost');
    assert.equal(parsed.profile, null);
  });

  it('rechaza mensajes sin el formato acordado', () => {
    assert.throws(() => parseSmsAlert('Ayuda estoy perdido'), SmsFormatError);
    assert.throws(() => parseSmsAlert(undefined), SmsFormatError);
    assert.throws(() => parseSmsAlert(`SENDA1 ${id} injury 20.6,-103.5`), SmsFormatError);
  });
});

describe('Validación de alertas', () => {
  const valid = () => ({
    id: randomUUID(),
    category: 'injury',
    createdAt: new Date(NOW - 1000).toISOString(),
    location: { latitude: 20.65, longitude: -103.54, accuracyMeters: 5 },
    profile: { name: '  Visitante  ', phone: '33-0000-0001' },
  });

  it('normaliza el teléfono y recorta el nombre sin modificar la entrada', () => {
    const input = valid();
    const parsed = parseAlert(input, NOW);
    assert.deepEqual(parsed.profile, { name: 'Visitante', phone: '3300000001' });
    assert.equal(input.profile.phone, '33-0000-0001');
  });

  it('informa todos los campos inválidos a la vez', () => {
    try {
      parseAlert(
        { id: 'x', category: 'fire', createdAt: 'ayer', location: { latitude: 91, longitude: 0 } },
        NOW,
      );
      assert.fail('Debió fallar');
    } catch (error) {
      const fields = error.details.map((detail) => detail.field).sort();
      assert.deepEqual(fields, ['category', 'createdAt', 'id', 'location.latitude']);
    }
  });

  it('rechaza cuerpos que no son objetos', () => {
    assert.throws(() => parseAlert([], NOW), /objeto JSON/);
    assert.throws(() => parseAlert(null, NOW), /objeto JSON/);
  });
});

describe('Contraseñas', () => {
  it('verifica la contraseña correcta y rechaza las demás', async () => {
    const hash = await hashPassword('una-clave-de-prueba');
    assert.match(hash, /^scrypt\$/);
    assert.equal(await verifyPassword('una-clave-de-prueba', hash), true);
    assert.equal(await verifyPassword('otra-clave', hash), false);
    assert.equal(await verifyPassword('x', 'formato-invalido'), false);
  });

  it('usa una sal distinta en cada hash', async () => {
    assert.notEqual(await hashPassword('misma-clave-123'), await hashPassword('misma-clave-123'));
  });
});

describe('Configuración', () => {
  it('usa valores predeterminados seguros', () => {
    const config = loadConfig({});
    assert.equal(config.port, 3000);
    assert.equal(config.ttn.apiKey, undefined);
    assert.equal(config.retentionDays, 90);
  });

  it('rechaza valores inválidos', () => {
    assert.throws(() => loadConfig({ PORT: 'abc' }));
    assert.throws(() => loadConfig({ LORA_PAYLOAD_KEY: '1234' }));
    assert.throws(() => loadConfig({ ADMIN_USERNAME: 'admin' }));
  });
});

describe('Comandos de baliza', () => {
  it('codifica reinicio e intervalo como en la versión original', () => {
    assert.equal(COMMANDS.reboot.encode(), 'ff10ff');
    assert.equal(COMMANDS.setInterval.encode(300), 'ff032c01');
  });

  it('valida el intervalo', () => {
    assert.equal(COMMANDS.setInterval.validate(60), null);
    assert.ok(COMMANDS.setInterval.validate(5));
    assert.ok(COMMANDS.setInterval.validate(70000));
    assert.ok(COMMANDS.setInterval.validate('60'));
  });
});
