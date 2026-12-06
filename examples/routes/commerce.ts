import { z } from 'zod';
import { createResponse, route } from '../../src/index';

const queryBoolean = z.preprocess(
  (value) => (value === 'true' || value === '1' ? true : value === 'false' || value === '0' ? false : value),
  z.boolean()
);

const checkoutValidationError = z.object({
  error: z.literal(true),
  message: z.string(),
  statusCode: z.literal(422),
  source: z.literal('validation'),
  target: z.literal('input'),
  issues: z.array(
    z.object({
      message: z.string(),
      path: z.array(z.union([z.string(), z.number()])),
      code: z.string().optional(),
    })
  ),
  timestamp: z.string(),
});

const checkoutOutput = z.object({
  checkoutId: z.string(),
  paymentIntentId: z.string(),
  dryRun: z.boolean(),
  currency: z.literal('usd'),
  subtotalCents: z.number().int(),
  serviceFeeCents: z.number().int(),
  totalCents: z.number().int(),
  customer: z.object({ email: z.email(), marketingOptIn: z.boolean() }),
  createdAt: z.string(),
});

const inventoryConflict = z.object({
  error: z.literal(true),
  statusCode: z.literal(409),
  message: z.string(),
  unavailableSeatIds: z.array(z.string()),
  retryable: z.boolean(),
});

const checkoutSchema = {
  input: z.object({
    params: z.object({ tenantId: z.string().min(2) }),
    query: z.object({ dryRun: queryBoolean.default(false) }),
    body: z.object({
      eventId: z.string().min(3),
      promoCode: z.string().min(3).optional(),
      customer: z.object({ email: z.email(), marketingOptIn: z.boolean().default(false) }),
      items: z
        .array(
          z.object({
            seatId: z.string(),
            tier: z.enum(['standard', 'premium', 'vip']),
            quantity: z.number().int().min(1).max(8),
            unitPriceCents: z.number().int().positive(),
          })
        )
        .min(1),
      metadata: z.object({ source: z.enum(['web', 'ios', 'android']), campaign: z.string().optional() }).optional(),
    }),
  }),
  output: { 201: checkoutOutput, 409: inventoryConflict, 422: checkoutValidationError },
};

export const createFestivalCheckoutSession = route(
  { method: 'POST', path: '/commerce/checkout/:tenantId', auth: false, schema: checkoutSchema },
  async (ctx) => {
    const body = ctx.validatedInput.body;
    const { tenantId } = ctx.validatedInput.params;
    const { dryRun } = ctx.validatedInput.query;

    // Simulated inventory domain error: seat `SOLD-OUT` is always taken.
    // Return a 409 JSON response matching the declared `inventoryConflict` schema.
    const unavailableSeatIds = body.items.filter((item) => item.seatId === 'SOLD-OUT').map((item) => item.seatId);
    if (unavailableSeatIds.length > 0) {
      return createResponse(409, {
        error: true as const,
        statusCode: 409 as const,
        message: `One or more seats are no longer available for tenant ${tenantId}`,
        unavailableSeatIds,
        retryable: true,
      });
    }

    const subtotalCents = body.items.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0);
    const serviceFeeCents = Math.round(subtotalCents * 0.08);
    const totalCents = subtotalCents + serviceFeeCents;

    // `output` declares 201, so the success response is sent with that status.
    // When `dryRun` is true, return a quote preview with deterministic dry-run IDs.
    return createResponse(201, {
      checkoutId: dryRun ? 'chk_dry_run' : `chk_${crypto.randomUUID().slice(0, 12)}`,
      paymentIntentId: dryRun ? 'pi_dry_run' : `pi_${crypto.randomUUID().slice(0, 12)}`,
      dryRun,
      currency: 'usd' as const,
      subtotalCents,
      serviceFeeCents,
      totalCents,
      customer: body.customer,
      createdAt: new Date().toISOString(),
    });
  }
);
