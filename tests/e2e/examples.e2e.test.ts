import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import * as commerceRoutes from '../../examples/routes/commerce';
import * as eventsRoutes from '../../examples/routes/events';
import { startVector } from '../../src/index';
import type { StandardSchemaV1, StartedVectorApp } from '../../src/types';
import { createClient, withRetry } from './support/http-client';

type OutputSchemaMap = Record<string | number, StandardSchemaV1> | StandardSchemaV1 | undefined;

function getRouteOutput(
  routeDef: { options: { schema?: { output?: OutputSchemaMap } } },
  status: number
): StandardSchemaV1 {
  const output = routeDef.options.schema?.output;
  if (!output) {
    throw new Error('Route has no output schema');
  }
  if ('~standard' in output) {
    return output as StandardSchemaV1;
  }
  const perStatus = (output as Record<string | number, StandardSchemaV1>)[status];
  if (!perStatus) {
    throw new Error(`Route output schema has no entry for status ${status}`);
  }
  return perStatus;
}

async function validateAgainstOutput(routeDef: any, status: number, body: unknown): Promise<void> {
  const result = await getRouteOutput(routeDef, status)['~standard'].validate(body);
  expect(result.issues ?? []).toEqual([]);
}

describe('E2E bundled examples (vector.config.ts + examples/routes)', () => {
  let app: StartedVectorApp | null = null;
  let client: ReturnType<typeof createClient>;

  const reservationBody = {
    eventId: 'evt_jazz_night',
    attendeeName: 'Ada Lovelace',
    attendeeEmail: 'ada@example.com',
    ticketCount: 2,
  };

  const checkoutBody = {
    eventId: 'evt_fest_01',
    customer: { email: 'shopper@example.com' },
    items: [{ seatId: 'A-12', tier: 'premium' as const, quantity: 2, unitPriceCents: 7500 }],
  };

  beforeAll(async () => {
    // Auth stub so `auth: true` routes pass without real tokens; port 0 keeps the suite collision-free.
    app = await startVector({
      configPath: './vector.config.ts',
      config: { port: 0, hostname: '127.0.0.1' },
      protectedHandler: async () => ({ id: 'user-example', email: 'example@vector.test', role: 'admin' }),
    });

    client = createClient(`http://127.0.0.1:${app.config.port}`);

    await withRetry(
      async () => {
        const response = await client.get('/health');
        if (response.status !== 200) {
          throw new Error('Server not ready');
        }
      },
      5,
      500
    );
  });

  afterAll(async () => {
    await app?.stop();
    app = null;
  });

  it('GET /events returns a list body matching its output schema (not deprecated)', async () => {
    const response = await client.get('/events?city=Chicago&page=2&includeSoldOut=true');
    expect(response.status).toBe(200);
    expect(response.data).toMatchObject({ city: 'Chicago', page: 2, includeSoldOut: true });
    expect(response.data.events[0]).toMatchObject({ id: 'evt_jazz_night', priceCents: 4500, soldOut: false });
    await validateAgainstOutput(eventsRoutes.listEvents, response.status, response.data);
  });

  it('GET /events/legacy demonstrates a deprecated depRoute with the same output shape', async () => {
    const response = await client.get('/events/legacy?city=Berlin');
    expect(response.status).toBe(200);
    expect(response.data.events).toEqual([]);
    await validateAgainstOutput(eventsRoutes.listLegacyEvents, response.status, response.data);
  });

  it('GET /events/:eventId validates params and query defaults', async () => {
    const response = await client.get('/events/evt_jazz_night');
    expect(response.status).toBe(200);
    expect(response.data).toMatchObject({ id: 'evt_jazz_night', timezone: 'America/Chicago' });
  });

  it('POST /reservations returns flat fields (no nested body key) matching its output schema', async () => {
    const response = await client.post('/reservations', reservationBody);
    expect(response.status).toBe(200);
    expect(response.data).toMatchObject({
      status: 'confirmed',
      eventId: 'evt_jazz_night',
      attendeeName: 'Ada Lovelace',
      ticketCount: 2,
      vip: false,
    });
    expect(response.data).not.toHaveProperty('body');
    await validateAgainstOutput(eventsRoutes.createReservation, response.status, response.data);
  });

  it('POST /commerce/checkout/:tenantId applies zod defaults and answers 201 per the output map', async () => {
    const response = await client.post('/commerce/checkout/tenant_eu', checkoutBody);
    expect(response.status).toBe(201);
    expect(response.data.customer).toMatchObject({ email: 'shopper@example.com', marketingOptIn: false });
    expect(response.data.totalCents).toBe(response.data.subtotalCents + response.data.serviceFeeCents);
    await validateAgainstOutput(commerceRoutes.createFestivalCheckoutSession, response.status, response.data);
  });

  it('POST /commerce/checkout/:tenantId simulates domain errors as 409, never as 200', async () => {
    const response = await client.post('/commerce/checkout/tenant_eu', {
      ...checkoutBody,
      items: [{ seatId: 'SOLD-OUT', tier: 'standard', quantity: 1, unitPriceCents: 1000 }],
    });
    expect(response.status).toBe(409);
    expect(response.data).toMatchObject({ error: true, statusCode: 409 });
  });

  it('does not reflect an arbitrary Origin with Access-Control-Allow-Credentials', async () => {
    const response = await fetch(`http://127.0.0.1:${app?.config.port}/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).not.toBe('https://evil.example');
    expect(response.headers.get('access-control-allow-credentials')).not.toBe('true');
  });
});
