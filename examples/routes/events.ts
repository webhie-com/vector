import { z } from 'zod';
import { depRoute, route } from '../../src/index';

const queryBoolean = z.preprocess(
  (value) => (value === 'true' || value === '1' ? true : value === 'false' || value === '0' ? false : value),
  z.boolean()
);

const CATALOG_EVENTS = [
  {
    id: 'evt_jazz_night',
    name: 'Rooftop Jazz Night',
    venue: 'Skyline Club',
    priceCents: 4500,
    soldOut: false,
  },
  {
    id: 'evt_food_fest',
    name: 'Street Food Festival',
    venue: 'Market Square',
    priceCents: 2500,
    soldOut: false,
  },
  {
    id: 'evt_midnight_synth',
    name: 'Midnight Synth Showcase',
    venue: 'Echo Hall',
    priceCents: 6000,
    soldOut: true,
  },
];

const eventListSchema = {
  input: z.object({
    query: z.object({
      city: z.string().min(2),
      page: z.coerce.number().int().min(1).default(1),
      includeSoldOut: queryBoolean.default(false),
    }),
  }),
  output: z.object({
    city: z.string(),
    page: z.number().int(),
    includeSoldOut: z.boolean(),
    events: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        venue: z.string(),
        priceCents: z.number().int(),
        soldOut: z.boolean(),
      })
    ),
  }),
};

export const listEvents = route(
  { method: 'GET', path: '/events', expose: true, schema: eventListSchema },
  async (ctx) => {
    const query = ctx.validatedInput.query;
    const events = query.includeSoldOut ? CATALOG_EVENTS : CATALOG_EVENTS.filter((event) => !event.soldOut);

    return {
      city: query.city,
      page: query.page,
      includeSoldOut: query.includeSoldOut,
      events,
    };
  }
);

// Demonstrates a deprecated operation: `depRoute` marks this endpoint `deprecated: true` in the OpenAPI spec and /docs.
export const listLegacyEvents = depRoute(
  { method: 'GET', path: '/events/legacy', expose: true, schema: eventListSchema },
  async (ctx) => {
    const query = ctx.validatedInput.query;

    return {
      city: query.city,
      page: query.page,
      includeSoldOut: query.includeSoldOut,
      events: [],
    };
  }
);

const eventDetailsSchema = {
  input: z.object({
    params: z.object({ eventId: z.string().min(3) }),
    query: z.object({ timezone: z.string().default('America/Chicago') }),
  }),
};

export const getEventById = route(
  { method: 'GET', path: '/events/:eventId', expose: true, schema: eventDetailsSchema },
  async (ctx) => {
    const eventId = ctx.validatedInput.params.eventId;
    const timezone = ctx.validatedInput.query.timezone;

    return {
      id: eventId,
      name: 'Rooftop Jazz Night',
      startsAt: '2026-04-11T19:30:00Z',
      timezone,
      venue: { name: 'Skyline Club', city: 'Chicago' },
      tags: ['music', 'nightlife', 'outdoor'],
    };
  }
);

const reservationSchema = {
  input: z.object({
    body: z.object({
      eventId: z.string().min(3),
      attendeeName: z.string().min(2),
      attendeeEmail: z.email(),
      ticketCount: z.number().int().min(1).max(10),
      vip: z.boolean().default(false),
      notes: z.string().max(240).optional(),
    }),
  }),
  output: z.object({
    reservationId: z.string(),
    status: z.literal('confirmed'),
    eventId: z.string(),
    attendeeName: z.string(),
    attendeeEmail: z.email(),
    ticketCount: z.number().int(),
    vip: z.boolean(),
    notes: z.string().optional(),
    createdAt: z.string(),
  }),
};

export const createReservation = route(
  { method: 'POST', path: '/reservations', expose: true, schema: reservationSchema },
  async (ctx) => {
    const body = ctx.validatedInput.body;

    return {
      reservationId: `rsv_${crypto.randomUUID().slice(0, 8)}`,
      status: 'confirmed' as const,
      ...body,
      createdAt: new Date().toISOString(),
    };
  }
);
