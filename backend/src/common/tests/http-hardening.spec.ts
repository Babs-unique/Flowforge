import {
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { HttpExceptionFilter } from '../filters/http-exception.filter.js';
import {
  applySecurityHeaders,
  securityHeadersMiddleware,
} from '../middleware/security-headers.middleware.js';
import { runWithObservabilityContext } from '../../observability/context/context.js';

function createResponse(path = '/api') {
  const headers = new Map<string, string | number | readonly string[]>();
  const response = {
    headersSent: false,
    statusCode: 200,
    body: undefined as unknown,
    headers,
    removeHeader(name: string) {
      headers.delete(name.toLowerCase());
    },
    setHeader(name: string, value: string | number | readonly string[]) {
      headers.set(name.toLowerCase(), value);
      return response;
    },
    status(code: number) {
      response.statusCode = code;
      return response;
    },
    json(payload: unknown) {
      response.body = payload;
      response.headersSent = true;
      return response;
    },
    request: { method: 'GET', path },
  };
  return response;
}

function createHost(response: ReturnType<typeof createResponse>) {
  return {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => response.request,
    }),
  };
}

describe('security headers', () => {
  it('applies baseline headers and removes fingerprinting in every environment', () => {
    const response = createResponse();
    response.setHeader('X-Powered-By', 'Express');
    applySecurityHeaders(response as never, false);

    expect(response.headers.get('x-powered-by')).toBeUndefined();
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('permissions-policy')).toContain('camera=()');
    expect(response.headers.get('strict-transport-security')).toBeUndefined();
  });

  it('adds HSTS in production and marks API responses non-cacheable while keeping Swagger assets usable', () => {
    const productionResponse = createResponse('/organizations');
    applySecurityHeaders(productionResponse as never, true);
    expect(productionResponse.headers.get('strict-transport-security')).toBe(
      'max-age=31536000; includeSubDomains',
    );

    const apiResponse = createResponse('/organizations');
    securityHeadersMiddleware()(
      { path: '/organizations' } as never,
      apiResponse as never,
      vi.fn(),
    );
    expect(apiResponse.headers.get('cache-control')).toBe('no-store');
    expect(apiResponse.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );

    const docsResponse = createResponse('/docs');
    securityHeadersMiddleware()(
      { path: '/docs' } as never,
      docsResponse as never,
      vi.fn(),
    );
    expect(docsResponse.headers.get('cache-control')).toBeUndefined();
    expect(docsResponse.headers.get('content-security-policy')).toBeUndefined();
  });
});

describe('HttpExceptionFilter', () => {
  it('returns a sanitized envelope with request context for HTTP exceptions', () => {
    const logger = vi.spyOn(Logger.prototype, 'error').mockImplementation();
    try {
      const response = createResponse('/organizations');
      const filter = new HttpExceptionFilter(true);
      runWithObservabilityContext({ requestId: 'req-hardening-1' }, () => {
        filter.catch(
          new BadRequestException(['name should not be empty']),
          createHost(response) as never,
        );
      });

      expect(response.statusCode).toBe(400);
      expect(response.body).toEqual({
        statusCode: 400,
        success: false,
        error: 'Bad Request',
        message: ['name should not be empty'],
        requestId: 'req-hardening-1',
      });
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(logger).not.toHaveBeenCalled();
    } finally {
      logger.mockRestore();
    }
  });

  it('never exposes unexpected exception messages or stack traces', () => {
    const logger = vi.spyOn(Logger.prototype, 'error').mockImplementation();
    try {
      const response = createResponse('/organizations');
      const filter = new HttpExceptionFilter(true);
      filter.catch(
        new Error('database password=super-secret failed'),
        createHost(response) as never,
      );

      expect(response.statusCode).toBe(500);
      expect(response.body).toEqual({
        statusCode: 500,
        success: false,
        error: 'Internal Server Error',
        message: 'Internal server error',
      });
      expect(JSON.stringify(response.body)).not.toContain('super-secret');
      expect(JSON.stringify(response.body)).not.toContain('stack');
      expect(logger).toHaveBeenCalledOnce();
    } finally {
      logger.mockRestore();
    }
  });

  it('keeps internal 5xx HTTP exception messages safe and handles body parser errors', () => {
    const response = createResponse('/auth/register');
    const filter = new HttpExceptionFilter(true);
    filter.catch(
      new InternalServerErrorException('raw database detail'),
      createHost(response) as never,
    );
    expect(response.statusCode).toBe(500);
    expect(response.body).toMatchObject({
      statusCode: 500,
      success: false,
      message: 'Internal server error',
    });

    const parserResponse = createResponse('/auth/register');
    filter.catch(
      { statusCode: 413, message: 'request entity too large' },
      createHost(parserResponse) as never,
    );
    expect(parserResponse.statusCode).toBe(413);
    expect(parserResponse.body).toMatchObject({
      statusCode: 413,
      success: false,
      message: 'Request payload too large',
    });
  });
});
