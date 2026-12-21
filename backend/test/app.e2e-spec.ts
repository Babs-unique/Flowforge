import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { createE2eContext } from './e2e/helpers.js';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const context = await createE2eContext();
    app = context.app;
  });

  it('/ (GET)', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toEqual({
          statusCode: 200,
          success: true,
          data: 'Welcome to flowforge API!',
        });
      });
  });

  it('limits requests globally per client IP', async () => {
    const statuses: number[] = [];

    for (let index = 0; index < 101; index += 1) {
      const response = await request(app.getHttpServer()).get('/');
      statuses.push(response.status);
    }

    expect(statuses.slice(0, 100).every((status) => status === 200)).toBe(true);
    expect(statuses[100]).toBe(429);
  });

  afterEach(async () => {
    await app.close();
  });
});
