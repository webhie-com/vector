import { describe, expect, it } from 'bun:test';
import {
  depRoute,
  ROUTE_GROUP_KIND as HTTP_ROUTE_GROUP_KIND,
  isRouteGroup as httpIsRouteGroup,
  routeGroup as httpRouteGroup,
  route,
} from '../../../src/http';
import {
  ROUTE_GROUP_KIND as INDEX_ROUTE_GROUP_KIND,
  isRouteGroup as indexIsRouteGroup,
  routeGroup as indexRouteGroup,
} from '../../../src/index';
import {
  ROUTE_GROUP_KIND as STATIC_ROUTE_GROUP_KIND,
  isRouteGroup as staticIsRouteGroup,
  routeGroup as staticRouteGroup,
} from '../../../src/static';
import {
  isRouteGroup,
  type LegacyRouteEntry,
  ROUTE_GROUP_KIND,
  type RouteGroupDefinition,
  routeGroup,
} from '../../../src/types';

describe('routeGroup & isRouteGroup', () => {
  // @behaviour ROUTE-GROUP-001
  it('exposes the exact same brand, helper, and guard across all public entrypoints', () => {
    expect(ROUTE_GROUP_KIND).toBe('vector:route-group');
    expect(HTTP_ROUTE_GROUP_KIND).toBe(ROUTE_GROUP_KIND);
    expect(INDEX_ROUTE_GROUP_KIND).toBe(ROUTE_GROUP_KIND);
    expect(STATIC_ROUTE_GROUP_KIND).toBe(ROUTE_GROUP_KIND);

    expect(httpRouteGroup).toBe(routeGroup);
    expect(indexRouteGroup).toBe(routeGroup);
    expect(staticRouteGroup).toBe(routeGroup);

    expect(httpIsRouteGroup).toBe(isRouteGroup);
    expect(indexIsRouteGroup).toBe(isRouteGroup);
    expect(staticIsRouteGroup).toBe(isRouteGroup);
  });

  // @behaviour ROUTE-GROUP-002
  it('copies and freezes the input routes array so external mutation cannot corrupt the group', () => {
    const getRoute = route({ method: 'GET', path: '/graphql' }, () => ({ method: 'GET' }));
    const postRoute = route({ method: 'POST', path: '/graphql' }, () => ({ method: 'POST' }));
    const extraRoute = route({ method: 'DELETE', path: '/graphql' }, () => ({ method: 'DELETE' }));

    const input = [getRoute, postRoute];
    const group: RouteGroupDefinition = routeGroup(input);

    // Mutate caller's array after construction
    input.push(extraRoute);
    input[0] = extraRoute;

    expect(group.kind).toBe(ROUTE_GROUP_KIND);
    expect(group.routes).toHaveLength(2);
    expect(group.routes[0]).toBe(getRoute);
    expect(group.routes[1]).toBe(postRoute);
    expect(Object.isFrozen(group)).toBe(true);
    expect(Object.isFrozen(group.routes)).toBe(true);
  });

  // @behaviour ROUTE-GROUP-003
  it('returns true for routeGroup(...) and cross-bundle duck-typed route group objects', () => {
    const getRoute = route({ method: 'GET', path: '/items' }, () => []);
    const postRoute = route({ method: 'POST', path: '/items' }, () => ({ id: 1 }));

    expect(isRouteGroup(routeGroup([]))).toBe(true);
    expect(isRouteGroup(routeGroup([getRoute, postRoute]))).toBe(true);

    // Cross-bundle simulation (e.g. object built in vector-framework/graphql or checkpoint bundle)
    const duckTyped = {
      kind: 'vector:route-group',
      routes: [getRoute, postRoute],
    };
    expect(isRouteGroup(duckTyped)).toBe(true);

    const nullProtoGroup = Object.assign(Object.create(null), {
      kind: 'vector:route-group',
      routes: [],
    });
    expect(isRouteGroup(nullProtoGroup)).toBe(true);
  });

  // @behaviour ROUTE-GROUP-003
  it('returns false for plain RouteDefinition, arrays, legacy tuples, primitives, null/undefined, wrong kind, and non-array routes', () => {
    const plainRoute = route({ method: 'GET', path: '/plain' }, () => 'ok');
    const deprecated = depRoute({ method: 'GET', path: '/old' }, () => 'old');
    const legacyTuple: LegacyRouteEntry = ['GET', /^\/legacy$/, [() => new Response('ok')], '/legacy'];
    const arrayWithProps = Object.assign([], { kind: ROUTE_GROUP_KIND, routes: [] });
    const fnWithProps = Object.assign(() => 'ok', { kind: ROUTE_GROUP_KIND, routes: [] });

    const nonGroups: unknown[] = [
      plainRoute,
      deprecated,
      [],
      [plainRoute],
      arrayWithProps,
      legacyTuple,
      fnWithProps,
      null,
      undefined,
      '',
      ROUTE_GROUP_KIND,
      0,
      42,
      true,
      false,
      Symbol(ROUTE_GROUP_KIND),
      1n,
      {},
      { kind: 'other', routes: [] },
      { kind: 'vector:route', routes: [] },
      { kind: 123, routes: [] },
      { kind: Symbol.for(ROUTE_GROUP_KIND), routes: [] },
      { routes: [plainRoute] },
      { kind: ROUTE_GROUP_KIND },
      { kind: ROUTE_GROUP_KIND, routes: null },
      { kind: ROUTE_GROUP_KIND, routes: undefined },
      { kind: ROUTE_GROUP_KIND, routes: {} },
      { kind: ROUTE_GROUP_KIND, routes: 'not-an-array' },
      { kind: ROUTE_GROUP_KIND, routes: plainRoute },
    ];

    for (const candidate of nonGroups) {
      expect(isRouteGroup(candidate)).toBe(false);
    }
  });
});
