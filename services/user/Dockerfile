# 1. Base stage: shared dependencies and toolchain
FROM node:22-alpine AS base
WORKDIR /app
RUN apk add --no-cache wget

# Copy workspace package manifests
COPY package*.json ./
COPY shared/package*.json ./shared/
COPY services/user/package*.json ./services/user/

# Mount host npm cache and deduplicate dependencies via workspaces
# A fresh machine (no npm cache) builds the 5 images at once: npm installs
# failed now and then (network errors, or esbuild's binary run right after
# being written: ETXTBSY), and make up stopped. sharing=locked makes the
# installs take turns on the shared cache, network errors are retried, and
# a failed install gets a second try.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm install --fetch-retries=5 --workspace=user-service --workspace=shared \
    || npm install --fetch-retries=5 --workspace=user-service --workspace=shared

# Build shared package (generates Prisma Client and compiles shared TS)
COPY shared ./shared
RUN cd shared && npm run build

# 2. Development stage
FROM base AS dev
ENV NODE_ENV=development

# Copy user source code last to preserve cache on previous layers
COPY services/user ./services/user

WORKDIR /app/services/user

# Ensure uploads directory exists with node ownership for named volume initialization
RUN mkdir -p /app/services/user/uploads/avatars && chown -R node:node /app/services/user/uploads

EXPOSE 3004
CMD ["npm", "run", "dev"]

# 3. Builder stage: compile TypeScript and prune dev dependencies
FROM base AS builder
COPY services/user ./services/user

WORKDIR /app
RUN npm run build --workspace=user-service
RUN npm prune --omit=dev --workspace=user-service --workspace=shared

# 4. Production stage: minimal runtime footprint
FROM node:22-alpine AS prod
WORKDIR /app/services/user
ENV NODE_ENV=production

RUN apk add --no-cache wget openssl

# Hoisted root modules + shared
COPY --chown=node:node package*.json /app/
COPY --chown=node:node --from=builder /app/node_modules /app/node_modules
COPY --chown=node:node --from=builder /app/shared/package*.json /app/shared/
COPY --chown=node:node --from=builder /app/shared/dist /app/shared/dist
COPY --chown=node:node --from=builder /app/shared/prisma /app/shared/prisma

# Service user artifacts & local modules
COPY --chown=node:node --from=builder /app/services/user/package*.json ./
COPY --chown=node:node --from=builder /app/services/user/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/services/user/dist ./dist

# Ensure uploads directory exists with node ownership for named volume initialization
RUN mkdir -p /app/services/user/uploads/avatars && chown -R node:node /app/services/user/uploads

USER node
EXPOSE 3004

CMD ["node", "dist/server.js"]