import { describe, expect, it } from 'bun:test';
import { buildCheckpointContextPayload } from '../../../src/core/checkpoint-bridge';
import { applyValidatedInput } from '../../../src/core/input-validation';
import { createContext } from '../../../src/core/request-pipeline';
import type { VectorRequest } from '../../../src/types';

/**
 * VEC-44 decision: `metadata` is already on the `buildCheckpointContextPayload`
 * allow-list, so `state` joins it — the parent forwards the middleware state bag in
 * the gateway context payload. The checkpoint child's own pick list
 * (`metadata`/`authUser`/`validatedInput`, see child-runtime `pickForwardedContextKeys`
 * and forwarder `FORWARD_FRAME_KEYS`) is unchanged, so children keep ignoring `state`.
 */
describe('buildCheckpointContextPayload allow-list', () => {
  const makeContext = () =>
    createContext({ url: 'http://localhost/state-payload', method: 'GET', headers: new Headers() } as VectorRequest);

  it('forwards state alongside metadata (both on the allow-list)', () => {
    const context = makeContext();
    context.metadata.tenant = 'acme';
    context.state.requestId = 'req-1';

    const payload = buildCheckpointContextPayload(context);
    expect(payload.metadata).toEqual({ tenant: 'acme' });
    expect(payload.state).toEqual({ requestId: 'req-1' });
  });

  it('keeps forwarding content and validatedInput', () => {
    const context = makeContext();
    context.content = { raw: true };
    applyValidatedInput(context, { query: { id: '7' } });

    const payload = buildCheckpointContextPayload(context);
    expect(payload.content).toEqual({ raw: true });
    expect(payload.validatedInput).toEqual({ query: { id: '7' } });
  });

  it('excludes request, params, query and cookies (allow-list unchanged besides state)', () => {
    const context = makeContext();

    const payload = buildCheckpointContextPayload(context);
    expect(payload.request).toBeUndefined();
    expect(payload.params).toBeUndefined();
    expect(payload.query).toBeUndefined();
    expect(payload.cookies).toBeUndefined();
    // `state` is initialized `{}` by createContext, so it is always present as an own key.
    expect(payload.state).toEqual({});
  });

  it('forwards authUser once authenticated and omits unparsed content/validatedInput', () => {
    const context = makeContext();
    context.authUser = { id: '7', role: 'admin' };

    const payload = buildCheckpointContextPayload(context);
    expect(payload.authUser).toEqual({ id: '7', role: 'admin' });
    // Fixed layout pre-initializes `content`/`validatedInput` as undefined own keys; the
    // direct typed reads still skip `undefined` values exactly like the old allow-list loop.
    expect('content' in payload).toBe(false);
    expect('validatedInput' in payload).toBe(false);
  });
});
