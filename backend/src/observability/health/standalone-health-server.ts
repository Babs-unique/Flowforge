import { createServer, type Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { HealthService } from './health.service.js';
import { getMetrics } from '../metrics/metrics.js';

export interface StandaloneHealthServerOptions {
  port: number;
  host?: string;
  health: HealthService;
  metricsEnabled?: boolean;
  metricsToken?: string;
}

export interface StandaloneHealthServerHandle {
  server: Server;
  port: number;
  host: string;
  close(): Promise<void>;
}

function tokenMatches(candidate: string, expected: string): boolean {
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export async function startStandaloneHealthServer(
  options: StandaloneHealthServerOptions,
): Promise<StandaloneHealthServerHandle> {
  const host = options.host ?? process.env.HEALTH_HOST?.trim() ?? '127.0.0.1';
  const health = options.health;
  const metricsEnabled = options.metricsEnabled ?? true;
  const metricsToken = options.metricsToken;

  const server = createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(
        request.url ?? '/',
        `http://${request.headers.host ?? 'localhost'}`,
      );
    } catch {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ status: 'bad_request' }));
      return;
    }
    const pathname = url.pathname;
    const method = request.method ?? 'GET';
    const sendJson = (status: number, body: unknown) => {
      if (response.headersSent) return;
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify(body));
    };

    if (method !== 'GET' && method !== 'HEAD') {
      response.setHeader('Allow', 'GET, HEAD');
      sendJson(405, { status: 'method_not_allowed' });
      return;
    }
    if (pathname === '/health/live' || pathname === '/health/liveness') {
      sendJson(200, health.getLiveness());
      return;
    }
    if (
      pathname === '/health/ready' ||
      pathname === '/health/readiness' ||
      pathname === '/health'
    ) {
      void health
        .getReadiness()
        .then((result) =>
          sendJson(result.status === 'ready' ? 200 : 503, result),
        )
        .catch(() => sendJson(503, { status: 'not_ready' }));
      return;
    }
    if (pathname === '/health/dependencies' || pathname === '/health/deps') {
      void health
        .getDependencies()
        .then((result) => sendJson(result.status === 'ok' ? 200 : 503, result))
        .catch(() => sendJson(503, { status: 'degraded', checks: [] }));
      return;
    }
    if (pathname === '/metrics') {
      if (!metricsEnabled) {
        sendJson(404, { status: 'disabled' });
        return;
      }
      if (metricsToken) {
        const authorization = request.headers.authorization;
        const headerToken =
          typeof request.headers['x-metrics-token'] === 'string'
            ? request.headers['x-metrics-token']
            : undefined;
        const bearer =
          typeof authorization === 'string' &&
          authorization.toLowerCase().startsWith('bearer ')
            ? authorization.slice(7).trim()
            : undefined;
        const candidate = (bearer ?? headerToken)?.trim();
        if (!candidate || !tokenMatches(candidate, metricsToken)) {
          sendJson(401, { status: 'unauthorized' });
          return;
        }
      }
      if (response.headersSent) return;
      response.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(getMetrics().render());
      return;
    }
    sendJson(404, { status: 'not_found' });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(options.port, host);
  });

  const address = server.address();
  const actualPort =
    typeof address === 'object' && address !== null
      ? address.port
      : options.port;

  return {
    server,
    port: actualPort,
    host,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
