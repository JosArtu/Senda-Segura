import { Router } from 'express';

import { requireWebhookSecret } from '../http/auth.js';
import { badRequest, conflict, forbidden } from '../http/errors.js';
import { requireJson } from '../http/middleware.js';
import { parseAlert } from '../services/alertInput.js';
import {
  decodeAlertPayload,
  decodeShortAlertPayload,
  encodeAckPayload,
  encodeShortAckPayload,
  PayloadError,
} from '../services/loraPayload.js';
import { parseSmsAlert, SmsFormatError } from '../services/smsParser.js';

// Integrations from the receiving infrastructure into the emergency API.
export function gatewayRoutes({ services, clock, limiters }) {
  const router = Router();
  const { config, incidents, beacons, audit, ttn } = services;

  // TTN's reception time, unless missing or implausible (ahead of the backend clock or
  // more than an hour old), in which case the backend clock is used.
  function receptionTime(message) {
    const now = clock.now();
    const received = Date.parse(message.uplink_message.received_at ?? message.received_at);
    return Number.isFinite(received) && received <= now && received >= now - 3_600_000
      ? received
      : now;
  }

  // The Things Network "uplink message" webhook. Configure the integration with a custom
  // header "X-Webhook-Secret" equal to TTN_WEBHOOK_SECRET.
  router.post(
    '/ttn/uplink',
    requireWebhookSecret(config.ttn.webhookSecret, { failures: limiters.ttnWebhookFailures }),
    requireJson,
    async (req, res) => {
      const deviceId = req.body?.end_device_ids?.device_id;
      const uplink = req.body?.uplink_message;
      if (typeof deviceId !== 'string' || !uplink || typeof uplink !== 'object') {
        return res.status(202).json({ ignored: true, reason: 'no_es_uplink' });
      }
      const short = uplink.f_port === config.ttn.shortAlertPort;
      if (uplink.f_port !== config.ttn.alertPort && !short) {
        return res.status(202).json({ ignored: true, reason: 'puerto_no_de_alerta' });
      }
      const beacon = beacons.get(deviceId);
      if (!beacon || !beacon.active) {
        audit.record('gateway.rejected', {
          targetType: 'beacon',
          targetId: deviceId.slice(0, 36),
          detail: { reason: 'baliza_no_autorizada' },
        });
        throw forbidden('La baliza no está registrada o está desactivada.');
      }
      if (typeof uplink.frm_payload !== 'string') throw badRequest('Falta frm_payload.');
      const frameCounter = Number.isInteger(uplink.f_cnt) ? uplink.f_cnt : null;
      if (short && config.loraPayloadKey && !config.allowUnsignedShortAlerts) {
        audit.record('gateway.rejected', {
          targetType: 'beacon',
          targetId: deviceId,
          detail: { reason: 'formato_corto_sin_firma' },
        });
        throw forbidden('El formato corto no lleva firma y la firma es obligatoria.');
      }

      let decoded;
      let shortId = null;
      try {
        const bytes = Buffer.from(uplink.frm_payload, 'base64');
        if (short) {
          // Unsigned (checked above); LoRaWAN's own frame authentication still applies.
          // Age is counted from the network reception time.
          const result = decodeShortAlertPayload(bytes, { receivedAt: receptionTime(req.body) });
          shortId = result.shortId;
          decoded = {
            ...result.alert,
            id: incidents.resolveShortId(shortId, result.alert.category),
          };
        } else {
          decoded = decodeAlertPayload(bytes, { key: config.loraPayloadKey });
        }
      } catch (error) {
        if (!(error instanceof PayloadError)) throw error;
        audit.record('gateway.rejected', {
          targetType: 'beacon',
          targetId: deviceId,
          detail: { reason: 'payload_invalido' },
        });
        throw badRequest(error.message);
      }
      const alert = parseAlert(decoded, clock.now());

      if (!incidents.exists(alert.id) && !beacons.checkFrameCounter(deviceId, frameCounter)) {
        audit.record('gateway.rejected', {
          targetType: 'beacon',
          targetId: deviceId,
          detail: { reason: 'contador_repetido', frameCounter },
        });
        throw conflict('El contador de tramas indica un mensaje repetido.');
      }

      const { duplicate, receiptId } = incidents.ingest(alert, {
        channel: 'lora',
        beaconId: deviceId,
        frameCounter,
        short,
      });
      beacons.markSeen(deviceId, frameCounter);

      // Acknowledge to the beacon so it can tell the phone the backend stored the alert.
      let ack = 'no_configurado';
      if (ttn.configured && config.ttn.sendAcks) {
        const result = await ttn.push(deviceId, {
          fPort: config.ttn.ackPort,
          payload: short ? encodeShortAckPayload(shortId) : encodeAckPayload(alert.id),
          priority: 'HIGHEST',
        });
        ack = result.queued ? 'en_cola' : 'fallido';
      }
      incidents.setReceiptAck(receiptId, ack);
      res
        .status(duplicate ? 200 : 201)
        .json({ alertId: alert.id, duplicate, ack, ...(short ? { format: 'corto' } : {}) });
    },
  );

  // Provider-agnostic inbound SMS webhook: { "from": "+523312345678", "body": "SENDA1 ..." }.
  router.post(
    '/sms/inbound',
    requireWebhookSecret(config.sms.webhookSecret, { failures: limiters.smsWebhookFailures }),
    requireJson,
    (req, res) => {
      let parsed;
      try {
        parsed = parseSmsAlert(req.body?.body, req.body?.from);
      } catch (error) {
        if (!(error instanceof SmsFormatError)) throw error;
        audit.record('gateway.rejected', {
          targetType: 'sms',
          detail: { reason: 'formato_invalido' },
        });
        throw badRequest(error.message);
      }
      const alert = parseAlert(parsed, clock.now());
      const { duplicate } = incidents.ingest(alert, { channel: 'sms' });
      res.status(duplicate ? 200 : 201).json({ alertId: alert.id, duplicate });
    },
  );

  return router;
}
