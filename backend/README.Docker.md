# Docker

`compose.yaml` starts PostgreSQL 16 and Redis 7 for local development. The
FlowForge application image built from `Dockerfile` contains the compiled API,
scheduler, and worker entrypoints.

## Start PostgreSQL and Redis

From `backend/` with `.env` populated (at minimum `DB_PASSWORD` and
`REDIS_PASSWORD`; `.env.example` lists all options):

```bash
docker compose up -d db redis
docker compose ps
```

The services expose `5432` and `6379` on localhost by default. Stop them with:

```bash
docker compose down
# Add -v to delete local database/Redis volumes.
```

## Build the application image

```bash
docker build -t flowforge-backend .
```

The multi-stage build installs dependencies, generates the Prisma client, and
compiles TypeScript. The runtime image installs production dependencies only,
copies `dist/`, and runs as the unprivileged `node` user. `.dockerignore`
excludes `.env`, `node_modules`, and local build output so secrets are not
baked into the image.

The default command starts the API:

```bash
docker run --rm --env-file .env -p 3000:3000 flowforge-backend
```

Run the scheduler and worker as separate containers with the same image:

```bash
docker run --rm --env-file .env -p 3031:3031 flowforge-backend node dist/scheduler.main.js
docker run --rm --env-file .env -p 3032:3032 flowforge-backend node dist/worker.main.js
```

Inside containers, set `DATABASE_URL` and `REDIS_HOST` to hostnames reachable
from the container network (for example `db` and `redis` when attached to the
Compose network), not `localhost`. Standalone health servers bind to
`HEALTH_HOST` (default `127.0.0.1`); set `HEALTH_HOST=0.0.0.0` if publishing
ports 3031/3032 from a container. Forward API port `3000` (or `PORT`).

The runtime image sets `NODE_ENV=production`, which enables Secure cookies and
requires HTTPS `CORS_ORIGINS`. For production containers, provide a
production-valid environment file with HTTPS origins and real secrets. For
local container smoke tests against localhost, override `NODE_ENV=development`
and use loopback-reachable `DATABASE_URL`/`REDIS_HOST` values (for example with
`--network host`), or provide HTTPS origins under `NODE_ENV=production`.

Apply migrations before starting the processes. The runtime image intentionally
omits devDependencies, which includes the Prisma CLI, so run migrations from a
checkout with `npm ci` (for example `docker compose up -d db redis && npx prisma
migrate deploy` on the host), or build a separate migration step/image that
includes the Prisma CLI. The API process does not run migrations automatically.

## Manual verification sequence

```bash
# In backend/ on the host
npm ci
docker compose up -d db redis
npx prisma migrate deploy
npm run build
npm run seed:manual
npm run start
npm run start:scheduler
npm run start:worker
```

Then run the Postman collection from another terminal with `npm run postman:test`.

## Cloud image publishing

Tag and push the built image to your registry:

```bash
docker tag flowforge-backend myregistry.example/flowforge-backend:latest
docker push myregistry.example/flowforge-backend:latest
```

For a different CPU architecture (for example building amd64 on Apple Silicon):

```bash
docker build --platform=linux/amd64 -t flowforge-backend .
```

See the [Docker Compose reference](https://docs.docker.com/go/compose-spec-reference/)
and [Dockerfile reference](https://docs.docker.com/go/dockerfile-reference/) for
more details.
