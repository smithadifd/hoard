# ============================================
# Hoard - Multi-stage Docker Build
# ============================================

# --- Dependencies ---
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
# --ignore-scripts: better-sqlite3 13 ships prebuilt binaries (incl. musl), but npm 10 in
# node:22-alpine still runs node-gyp for it and fails (no python/make/g++). No other
# dependency needs an install script to run.
RUN npm ci --only=production --ignore-scripts

# --- Builder ---
FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --ignore-scripts
COPY . .
# Create data directory for SQLite
RUN mkdir -p /app/data
ENV NEXT_TELEMETRY_DISABLED=1
# NEXT_PUBLIC_* vars are inlined at build time — must be set before build
ARG NEXT_PUBLIC_APP_URL=https://hoard.home
ENV NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL
RUN npm run build
# The page check needs the query code, which the standalone app holds only inside its own bundle
RUN node scripts/build-page-check.mjs .next/page-check-worker.cjs

# --- Runner ---
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# Copy built application
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# Copy migration files and startup script
COPY --from=builder --chown=nextjs:nodejs /app/drizzle ./drizzle
COPY --from=builder --chown=nextjs:nodejs /app/scripts/start.mjs ./scripts/start.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/account-issuer-migration.mjs ./scripts/account-issuer-migration.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/test-mode-policy.mjs ./scripts/test-mode-policy.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/seed-demo.mjs ./scripts/seed-demo.mjs
COPY --from=builder --chown=nextjs:nodejs /app/data/demo ./data/demo

# Copy the page check that scripts/deploy.sh runs in the new container
COPY --from=builder --chown=nextjs:nodejs /app/scripts/page-check.mjs ./scripts/page-check.mjs
COPY --from=builder --chown=nextjs:nodejs /app/.next/page-check-worker.cjs ./scripts/page-check-worker.cjs

# Create data directory for SQLite with proper permissions
RUN mkdir -p /app/data && chown nextjs:nodejs /app/data

USER nextjs

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

CMD ["node", "scripts/start.mjs"]
