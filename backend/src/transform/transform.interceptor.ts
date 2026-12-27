import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, map } from 'rxjs';
import { Response } from 'express';

@Injectable()
export class TransformInterceptor<T> implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const response = context.switchToHttp().getResponse<Response>();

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
