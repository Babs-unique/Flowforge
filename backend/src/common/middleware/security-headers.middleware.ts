import type { NextFunction, Request, Response } from 'express';

export interface SecurityHeaderOptions {
  isProduction?: boolean;
}

export function applySecurityHeaders(
  response: Response,
  isProduction = false,
): void {
  response.removeHeader('X-Powered-By');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-DNS-Prefetch-Control', 'off');
  response.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  response.setHeader(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=()',
  );
  if (isProduction) {
    response.setHeader(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains',
    );
  }
}

export function securityHeadersMiddleware(options: SecurityHeaderOptions = {}) {
  const isProduction = options.isProduction === true;
  return (request: Request, response: Response, next: NextFunction): void => {
    applySecurityHeaders(response, isProduction);
    const path = request.path || request.originalUrl || '';
    // Authenticated API responses contain tenant data and must not be stored by
    // browsers or intermediary caches. Keep Swagger UI assets usable.
    if (!path.startsWith('/docs')) {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; frame-ancestors 'none'",
      );
    }
    next();
  };
}
