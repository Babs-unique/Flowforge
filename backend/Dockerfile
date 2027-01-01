# syntax=docker/dockerfile:1

ARG NODE_VERSION=26.13.1

# --- Build stage: install dev dependencies, generate Prisma client, compile ---
FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /usr/src/app
# prisma.config.ts requires DATABASE_URL even for `prisma generate`, which does
# not connect to a database. This build-stage placeholder is never used at runtime.
ENV DATABASE_URL=postgresql://build:build@localhost:5432/build

COPY package.json package-lock.json ./
RUN npm ci

COPY prisma.config.ts tsconfig.json tsconfig.build.json nest-cli.json ./
COPY prisma ./prisma
COPY src ./src

RUN npm run build

# --- Runtime stage: production dependencies and compiled output only ---------
FROM node:${NODE_VERSION}-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /usr/src/app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --from=build /usr/src/app/dist ./dist

# Run as the unprivileged node user.
USER node

EXPOSE 3000

# API entrypoint. Override the command to run the scheduler or worker with the
# same image:
#   docker run --env-file .env <image> node dist/scheduler.main.js
#   docker run --env-file .env <image> node dist/worker.main.js
CMD ["node", "dist/main.js"]
