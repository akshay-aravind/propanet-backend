# syntax=docker/dockerfile:1
#
# Propanet API — multi-stage build.
#
# Three stages so the runtime image carries only what it needs to run: no compiler,
# no dev dependencies, no source. That is a smaller image, a faster pull, and a
# meaningfully smaller attack surface than shipping the build environment.

# ── deps ──────────────────────────────────────────────────────────────────────
# Dependencies in their own stage so this layer is cached on the lockfile alone —
# editing application code does not re-run a full yarn install.
FROM node:22-alpine AS deps
WORKDIR /app

# Prisma's engines need libc compatibility on Alpine.
RUN apk add --no-cache libc6-compat

COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile

# ── build ─────────────────────────────────────────────────────────────────────
FROM node:22-alpine AS build
WORKDIR /app
RUN apk add --no-cache libc6-compat

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# The client must be generated before tsc: the build imports types from it.
RUN yarn prisma generate
RUN yarn build

# Drop dev dependencies from the tree that gets copied into the runtime stage.
RUN yarn install --frozen-lockfile --production && yarn cache clean

# ── runtime ───────────────────────────────────────────────────────────────────
FROM node:22-alpine AS runtime
WORKDIR /app

RUN apk add --no-cache libc6-compat tini

ENV NODE_ENV=production
ENV PORT=4000

# Run as an unprivileged user. The node image ships a `node` user for exactly this;
# a compromised process should not be root inside the container.
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/package.json ./package.json
# Schema, migrations and the RLS policies travel with the image so a deploy can run
# `prisma migrate deploy` against the database it is about to serve.
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/prisma.config.ts ./prisma.config.ts

USER node

EXPOSE 4000

# tini as PID 1 so SIGTERM actually reaches Node. Without an init, signals are not
# forwarded and the app's shutdown hooks never run — every deploy would sever
# in-flight database transactions instead of draining them.
ENTRYPOINT ["/sbin/tini", "--"]

# The readiness endpoint, used by the orchestrator and by `docker compose`.
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/src/main.js"]
