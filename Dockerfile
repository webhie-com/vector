# Multi-stage build for Vector API Framework (VEC-6).
# Stages: base -> deps -> build -> { test, example }.
# `example` is the runnable image (dist/cli.js + example routes).
# Load/benchmark runs live outside Docker (see VEC-5 / VEC-36).
# Pin matches .bun-version; bump both together.
# WORKDIR avoids "/app" and "/vector" prefixes: check-dist.ts greps
# bundles for the raw build-dir string, which would match
# "favicon/apple-touch-icon.png" or the "/vector-checkpoints" socket root.
FROM oven/bun:canary-alpine@sha256:97b2c2a6880149219066d29b0c523623dcf37142b0fed9d3926017ebe2faacb6 AS base
WORKDIR /source

# Install dependencies from the committed text lockfile only.
FROM base AS deps
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile

# Build stage: compiles src -> dist (cli.js, bundles, dts, shims).
FROM base AS build
COPY --from=deps /source/node_modules ./node_modules
COPY package.json bun.lock bunfig.toml tsconfig.json tsconfig.build.json tsconfig.dts.json ./
COPY src ./src
COPY scripts ./scripts
RUN bun run build

# Test stage: runs the real suites (unit + e2e) and propagates failures.
FROM base AS test
ENV NODE_ENV=test

COPY --from=deps /source/node_modules ./node_modules
COPY . .
COPY --from=build /source/dist ./dist

CMD ["sh", "-c", "bun run test && bun run test:e2e"]

# Example stage: the actual runtime image. Serves dist/cli.js with the
# example routes (examples/* import ../../src on purpose, so src/ ships).
# App code and dependencies stay root-owned (read-only to the non-root
# `nodejs` user); only ./.vector is writable for checkpoint state.
FROM base AS example
ENV NODE_ENV=production

# Create non-root user; /source and app files remain root-owned (read-only).
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001

# Vector has zero runtime dependencies; the example routes import only `zod`
# and the optional `graphql` peer (both zero-dep), so ship only those two.
COPY --from=deps /source/node_modules/zod ./node_modules/zod
COPY --from=deps /source/node_modules/graphql ./node_modules/graphql
COPY --from=build /source/dist ./dist
COPY examples ./examples
COPY src ./src
COPY vector.config.ts package.json ./

# Writable home for checkpoint state (config storageDir ./.vector) only.
RUN mkdir -p /source/.vector && \
    chown -R nodejs:nodejs /source/.vector

USER nodejs

EXPOSE 3000

# busybox wget ships on alpine; /health comes from examples/routes/health.ts.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

# Bind 0.0.0.0 explicitly: vector.config.ts defaults hostname to localhost,
# which is unreachable from outside the container.
CMD ["bun", "run", "dist/cli.js", "start", "--config", "./vector.config.ts", "--host", "0.0.0.0", "--port", "3000"]
