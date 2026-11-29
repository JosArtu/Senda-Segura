import { HttpError } from '../http/errors.js';

export const DEVICE_ID_PATTERN = /^[a-z0-9](?:[-]?[a-z0-9]){2,35}$/;

// Beacon maintenance commands sent as LoRaWAN downlinks on the command port.
export const COMMANDS = {
  reboot: {
    validate: () => null,
    encode: () => 'ff10ff',
  },
  setInterval: {
    validate: (value) =>
      Number.isInteger(value) && value >= 10 && value <= 65535
        ? null
        : 'value debe ser un entero de 10 a 65535 segundos.',
    encode: (seconds) => {
      const bytes = Buffer.alloc(2);
      bytes.writeUInt16LE(seconds);
      return `ff03${bytes.toString('hex')}`;
    },
  },
};

// Thin client for The Things Network Application Server downlink queue.
export function createTtnClient({ config, fetchImpl = globalThis.fetch, timeoutMs = 10_000 }) {
  const { region, appId, apiKey } = config.ttn;
  const configured = Boolean(appId && apiKey);

  async function push(deviceId, { fPort, payload, confirmed = false, priority = 'NORMAL' }) {
    if (!configured) {
      throw new HttpError(503, 'ttn_no_configurado', 'La integración con TTN no está configurada.');
    }
    if (!DEVICE_ID_PATTERN.test(deviceId))
      throw new Error('Identificador de dispositivo inválido.');
    const url = `https://${region}.cloud.thethings.network/api/v3/as/applications/${encodeURIComponent(
      appId,
    )}/devices/${encodeURIComponent(deviceId)}/down/push`;
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          downlinks: [
            { f_port: fPort, frm_payload: payload.toString('base64'), priority, confirmed },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return { queued: false, status: null, reason: error?.name ?? 'network_error' };
    }
    return { queued: response.ok, status: response.status };
  }

  return { configured, push };
}
