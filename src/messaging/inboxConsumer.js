import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { withTransaction } from '../db/pool.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { getSchemaRegistry } from './schemaRegistry.js';
import { enqueue } from './outboxRepository.js';
import { toApi } from '../events/repository.js';
import { applyAttendeeCount, moderation, renameMerchant } from '../events/lifecycle.js';

const QUEUE = 'event-service.inbox';
const RETRY_QUEUE = 'event-service.inbox.retry';
const MAX_RETRIES = 3;

// Se completa a medida que event-service necesite reaccionar a eventos de otros dominios.
// Cada handler recibe `data` del sobre, el `client` de una transacción ya abierta y el
// `envelope` completo (para encolar algo propio con `causationId: envelope.eventId`, si aplica).
const handlers = {
  'merchant.verified': async (data, client) => {
    await client.query(
      `INSERT INTO verified_merchants (merchant_id, user_id, business_name, verified_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (merchant_id) DO UPDATE
         SET user_id = EXCLUDED.user_id, business_name = EXCLUDED.business_name, verified_at = EXCLUDED.verified_at`,
      [data.merchantId, data.userId, data.businessName, data.verifiedAt],
    );
  },

  // RF: derecho de supresión (Ley 1581). Cancela los eventos futuros del organizador, anonimiza
  // su nombre visible en TODOS sus eventos (también los pasados: es dato personal) y borra su
  // proyección de comercio verificado (si no, el negocio sigue ahí y, aunque la cuenta borrada
  // no pueda volver a autenticarse, el dato de comercio queda retenido sin ningún propósito).
  'account.deleted': async (data, client, envelope) => {
    // FOR UPDATE: bloquea las filas mientras se cancelan, en orden de id. Así una cancelación concurrente
    // (cancelEvent) que ya se comprometió se ve aquí como 'cancelled' y no se publica dos veces con la misma versión.
    const { rows: toCancel } = await client.query(
      `SELECT id, title, version FROM events
       WHERE organizer_id = $1 AND starts_at > now() AND status NOT IN ('cancelled', 'expired')
       ORDER BY id FOR UPDATE`,
      [data.userId],
    );

    for (const event of toCancel) {
      const version = event.version + 1;
      await client.query(
        `UPDATE events SET status = 'cancelled', version = $2, updated_at = now() WHERE id = $1`,
        [event.id, version],
      );
      await enqueue(client, {
        exchange: 'festa.event',
        routingKey: 'event.cancelled',
        payload: {
          eventId: event.id,
          organizerId: data.userId,
          title: event.title,
          reason: 'El organizador eliminó su cuenta.',
          cancelledAt: data.deletedAt,
          version,
        },
        causationId: envelope.eventId,
      });
    }

    // Versionado y publicado como event.updated (mismo "snapshot completo" que event.published,
    // ver contracts/events/event/event.updated.schema.json): sin esto, booking/payment/ai/etc.
    // nunca se enteran del cambio y se quedan con el nombre viejo en su propia copia para
    // siempre, aunque nuestra BD ya esté anonimizada.
    const { rows: anonymized } = await client.query(
      `UPDATE events SET organizer_name = 'Organizador eliminado', version = version + 1, updated_at = now()
       WHERE organizer_id = $1 AND organizer_name <> 'Organizador eliminado'
       RETURNING *, ST_X(venue_location::geometry) AS lng, ST_Y(venue_location::geometry) AS lat`,
      [data.userId],
    );
    for (const row of anonymized) {
      await enqueue(client, {
        exchange: 'festa.event',
        routingKey: 'event.updated',
        payload: toApi(row),
        causationId: envelope.eventId,
      });
    }

    await client.query('DELETE FROM verified_merchants WHERE user_id = $1', [data.userId]);
  },

  // RF7: conteo de asistentes (y event.sold_out si se llena).
  // El conteo se ordena por attendanceVersion (la sube booking en cada cambio): un mensaje viejo no pisa uno nuevo.
  'attendance.confirmed': (data, client, envelope) =>
    applyAttendeeCount(client, data.eventId, data.attendeeCount, data.confirmedAt, envelope.eventId, data.attendanceVersion),
  'attendance.cancelled': (data, client, envelope) =>
    applyAttendeeCount(client, data.eventId, data.attendeeCount, data.cancelledAt, envelope.eventId, data.attendanceVersion),

  // RF14: moderación manual del equipo (user-service).
  'moderation.event_hidden': (data, client, envelope) => moderation.hideEvent(client, data.eventId, envelope.eventId),
  'moderation.event_restored': (data, client, envelope) => moderation.restoreEvent(client, data.eventId, envelope.eventId),
  'moderation.user_suspended': (data, client, envelope) => moderation.hideUserEvents(client, data, envelope.eventId),
  'moderation.user_reinstated': (data, client, envelope) => moderation.restoreUserEvents(client, data, envelope.eventId),

  'merchant.updated': (data, client, envelope) => renameMerchant(client, data, envelope.eventId),
};

/**
 * Consume `event-service.inbox` siguiendo contracts/README.md § Consumir: valida el sobre y
 * `data` contra los esquemas reales (y que el productor declarado sea el dueño real de ese
 * eventType), es idempotente (tabla processed_events), reintenta errores transitorios vía
 * inbox.retry y manda a la DLQ los permanentes (dato inválido, productor falso o reintentos
 * agotados).
 *
 * Usa un canal CON confirms: encolar el reintento (`channel.sendToQueue` en handleFailure)
 * espera la confirmación del broker antes de hacer `ack` del mensaje original. Sin eso, si
 * RabbitMQ se cae justo entre las dos operaciones, el original queda confirmado y el
 * reintento se pierde sin que nadie se entere.
 */
export async function startInboxConsumer(connection) {
  const registry = getSchemaRegistry(config.contractsDir);
  const channel = await connection.createConfirmChannel();
  await channel.prefetch(10);

  await channel.consume(QUEUE, (msg) => {
    if (!msg) return;
    handle(channel, msg, registry).catch((err) => logger.error(err, 'error inesperado manejando un mensaje del inbox'));
  });

  return channel;
}

async function handle(channel, msg, registry) {
  let envelope;
  try {
    envelope = JSON.parse(msg.content.toString());
  } catch (err) {
    // Sin separar esto del resto, el mensaje queda sin ack/nack y, con prefetch 10, el
    // consumidor se atasca después de 10 mensajes corruptos.
    logger.error({ err }, 'mensaje del inbox no es JSON, va directo a la DLQ');
    return channel.nack(msg, false, false);
  }

  if (!registry.validateEnvelope(envelope)) {
    logger.error({ errors: registry.validateEnvelope.errors }, 'el sobre no cumple envelope.schema.json, va directo a la DLQ');
    return channel.nack(msg, false, false);
  }

  // Capa extra de defensa: hoy todos los servicios comparten un único usuario de RabbitMQ
  // (ver festa-infra), así que RabbitMQ por sí solo no impide que cualquiera publique un
  // mensaje bien formado con un `producer`/exchange ajeno. Ninguno de los dos es retryable:
  // el mensaje nunca va a dejar de estar mal.
  const expectedProducer = registry.getExpectedProducer(envelope.eventType);
  if (expectedProducer && envelope.producer !== expectedProducer) {
    logger.error(
      { expectedProducer, actual: envelope.producer, eventType: envelope.eventType },
      'el productor declarado no es el dueño de este eventType, va directo a la DLQ',
    );
    return channel.nack(msg, false, false);
  }

  const expectedExchange = registry.getExpectedExchange(envelope.eventType);
  const origin = originExchange(msg);
  if (expectedExchange && origin !== expectedExchange) {
    logger.error(
      { expectedExchange, actual: origin, eventType: envelope.eventType },
      'llegó por un exchange distinto al que declara su esquema, va directo a la DLQ',
    );
    return channel.nack(msg, false, false);
  }

  const validateData = registry.getDataValidator(envelope.eventType);
  if (validateData && !validateData(envelope.data)) {
    // Dato inválido es un error PERMANENTE (contracts/README.md § Consumir): si esto entrara
    // al handler, fallaría contra una restricción de la BD y se trataría como falla transitoria
    // (reintentos), cuando en realidad el mensaje nunca va a poder procesarse.
    logger.error(
      { errors: validateData.errors, eventType: envelope.eventType },
      '`data` no cumple su esquema, va directo a la DLQ',
    );
    return channel.nack(msg, false, false);
  }

  const handler = handlers[envelope.eventType];
  if (!handler) {
    logger.info({ eventType: envelope.eventType }, 'sin handler para este tipo de evento todavía, se confirma sin efecto');
    return channel.ack(msg);
  }

  try {
    await withTransaction(async (client) => {
      const already = await client.query('SELECT 1 FROM processed_events WHERE event_id = $1', [envelope.eventId]);
      if (already.rowCount > 0) return; // duplicado: no se repite el efecto

      await handler(envelope.data, client, envelope);
      await client.query(
        'INSERT INTO processed_events (event_id, event_type) VALUES ($1, $2)',
        [envelope.eventId, envelope.eventType],
      );
    });
    channel.ack(msg);
  } catch (err) {
    await handleFailure(channel, msg, envelope, err);
  }
}

async function handleFailure(channel, msg, envelope, err) {
  const rawRetryCount = msg.properties.headers?.['x-retry-count'] ?? 0;
  const retryCount = Number(rawRetryCount);

  // `Number('algo-raro')` es NaN, y NaN >= MAX_RETRIES siempre da false: sin esto, un header
  // corrupto o forjado (mismo problema de fondo que no separar exchange/productor del mensaje)
  // reintentaría para siempre en vez de agotarse. Negativo tampoco es válido.
  if (!Number.isInteger(retryCount) || retryCount < 0) {
    logger.error({ rawRetryCount, eventType: envelope.eventType }, 'x-retry-count inválido, va directo a la DLQ');
    return channel.nack(msg, false, false);
  }

  if (retryCount >= MAX_RETRIES) {
    logger.error({ err, eventType: envelope.eventType, retryCount }, 'reintentos agotados, va a la DLQ');
    return channel.nack(msg, false, false);
  }

  logger.warn({ err, eventType: envelope.eventType, retryCount }, 'falla transitoria, se reintenta');
  try {
    await new Promise((resolve, reject) => {
      channel.sendToQueue(
        RETRY_QUEUE,
        msg.content,
        {
          ...msg.properties,
          headers: {
            ...msg.properties.headers,
            'x-retry-count': retryCount + 1,
            // La cola de reintento devuelve el mensaje por el exchange por defecto (fields.exchange vacío):
            // el origen viaja firmado para que la comprobación del exchange lo siga aceptando.
            'x-origin-exchange': originExchange(msg),
            'x-origin-signature': signOrigin(originExchange(msg), msg.content),
          },
        },
        (publishErr) => (publishErr ? reject(publishErr) : resolve()),
      );
    });
    // Solo se confirma el original una vez el broker confirmó que recibió el reintento.
    channel.ack(msg);
  } catch (publishErr) {
    // No se sabe si el reintento llegó: no se hace ack ni nack. Si la conexión/canal se cayó
    // (lo más probable aquí), RabbitMQ va a redeliverlo solo cuando el consumidor reconecte;
    // processed_events ya cubre que el reintento llegue dos veces.
    logger.error({ err: publishErr }, 'no se pudo confirmar el reintento, se deja el mensaje sin confirmar');
  }
}

// Export solo para pruebas.
/** Firma del origen de un reintento, atada al contenido exacto del mensaje (no se puede pasar a otro). */
function signOrigin(origin, content) {
  const digest = createHash('sha256').update(content).digest('hex');
  return createHmac('sha256', config.inboxRetryKey).update(`${origin}\n${digest}`).digest('hex');
}

/**
 * Exchange por el que llegó el mensaje originalmente. Un reintento vuelve a la inbox desde la cola de reintento
 * (dead-letter por el exchange por defecto, así que `fields.exchange` llega vacío): su origen va en
 * `x-origin-exchange`, firmado por este servicio en `x-origin-signature`. Un mensaje metido en la inbox por el
 * exchange por defecto (el permiso amq.default de cualquier servicio lo permite) no trae una firma válida: cuenta
 * como vacío y va a la DLQ.
 */
function originExchange(msg) {
  const exchange = msg.fields?.exchange ?? '';
  if (exchange !== '') return exchange;
  const headers = msg.properties?.headers ?? {};
  const origin = headers['x-origin-exchange'];
  const signature = headers['x-origin-signature'];
  if (typeof origin !== 'string' || typeof signature !== 'string') return '';
  const expected = Buffer.from(signOrigin(origin, msg.content), 'hex');
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected) ? origin : '';
}

export const _internal = { handlers, handle, handleFailure, originExchange };
