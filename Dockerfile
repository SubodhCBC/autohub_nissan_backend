# syntax=docker/dockerfile:1.7
#
# AutoHub API image (Azure Container Apps).
#
#   docker build -t autohub-api .                      # runtime image (default target)
#   docker build --target migrate -t autohub-migrate .  # one-off migration job
#
# The runtime image holds production dependencies and compiled JavaScript only:
# no TypeScript sources, no Prisma CLI, no .env, no package manager cache. It
# runs as the unprivileged `node` user. Configuration (including secrets) is
# injected by Container Apps from Key Vault at run time.
#
# Pin the base image by digest in your registry mirror for reproducible builds.

# Pinned: the npm bundled with node:22.23.2-bookworm-slim is broken (missing fs-minipass).
ARG NODE_IMAGE=node:22.22.0-bookworm-slim
# npm 10 (bundled with Node 22) crashes on this dependency graph, and upgrading
# it in place hits an npm self-update bug, so npm 11 is run through npx.
ARG NPM_VERSION=11.21.0

# --- build: install everything, generate the Prisma client, compile ---------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
ENV CI=true NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false
ARG NPM_VERSION

COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
# `npm ci` runs only the install scripts approved in package.json "allowScripts"
# (argon2, prisma) and then `postinstall: prisma generate`.
RUN --mount=type=cache,target=/root/.npm npx --yes npm@${NPM_VERSION} ci

COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN npm run build

# --- migrate: owner-credential job, run by the pipeline before a rollout ----------
FROM build AS migrate
USER node
CMD ["npx", "--no-install", "prisma", "migrate", "deploy"]

# --- production dependencies only --------------------------------------------------
# No install scripts are needed: argon2 and sharp ship prebuilt binaries, and
# the Prisma client is already generated and compiled into dist/.
# @prisma/client lists the Prisma CLI and TypeScript as optional peers, so npm
# marks them `devOptional` and `--omit=dev` keeps them; they are deleted here
# (nothing at run time needs a devOptional package).
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
ENV CI=true NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false
ARG NPM_VERSION
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npx --yes npm@${NPM_VERSION} ci --omit=dev --ignore-scripts \
 && node -e "const fs=require('fs');for(const [p,m] of Object.entries(require('./package-lock.json').packages)){if(p&&m.devOptional)fs.rmSync(p,{recursive:true,force:true})}" \
 && find node_modules/.bin -xtype l -delete

# --- runtime ---------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production PORT=4000
WORKDIR /app

COPY --from=prod-deps --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY --chown=root:root package.json ./

# Files are owned by root and read-only for the app user; the process cannot
# modify its own code. Nothing is written to disk at run time (uploads stay in memory).
USER node
EXPOSE 4000
CMD ["node", "--enable-source-maps", "--import", "./dist/instrumentation.js", "dist/main.js"]
