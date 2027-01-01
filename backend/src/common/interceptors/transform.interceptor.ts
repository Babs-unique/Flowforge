import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, map } from 'rxjs';
import { Request, Response } from 'express';

@Injectable()
export class TransformInterceptor<T> implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const response = context.switchToHttp().getResponse<Response>();
    const request = context.switchToHttp().getRequest<Request>();
    const path = request.path || request.originalUrl || '';
    // Health and Prometheus endpoints use their own operational payloads and
    // content types instead of the JSON API response envelope.
    if (
      path === '/metrics' ||
      path === '/health' ||
      path.startsWith('/health/')
    ) {
      return next.handle();
    }

    // Keep successful API responses in a consistent envelope for clients.
    const statusCode = response.statusCode ?? 200;
    return next.handle().pipe(
      map((data: T) => {
        return {
          statusCode,
          success: true,
          data,
        };
      }),
    );
  }
}
