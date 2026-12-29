import { ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { TransformInterceptor } from '../../src/transform/transform.interceptor.js';

export interface E2eContext {
  app: INestApplication<App>;
  prisma: PrismaService;
  module: TestingModule;
}

export async function createE2eContext(): Promise<E2eContext> {
  process.env.NODE_ENV = 'test';
  process.env.JWT_ACCESS_SECRET ??=
    'e2e-access-secret-that-is-at-least-32-bytes';
  process.env.JWT_REFRESH_SECRET ??=
    'e2e-refresh-secret-that-is-at-least-32-bytes';

  const module = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = module.createNestApplication();
  app.use(cookieParser());
  app.useGlobalInterceptors(new TransformInterceptor());
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.init();

  return {
    app,
    prisma: module.get(PrismaService),
    module,
  };
}

function trustedOrigin(): string {
  return (process.env.CORS_ORIGINS ?? 'http://localhost:3030')
    .split(',')[0]!
    .trim()
    .replace(/\/$/, '');
}

export interface RegisteredUser {
  id: string;
  email: string;
  password: string;
  agent: ReturnType<typeof request.agent>;
}

export async function registerUser(
  app: INestApplication<App>,
  seed: string,
): Promise<RegisteredUser> {
  const agent = request.agent(app.getHttpServer());
  agent.set('Origin', trustedOrigin());
  const password = 'TestPassword123!';
  const email = `${seed}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const response = await agent
    .post('/auth/register')
    .send({ email, password, name: seed })
    .expect(201);

  return {
    id: response.body.data.id,
    email,
    password,
    agent,
  };
}

export async function loginUser(
  app: INestApplication<App>,
  email: string,
  password: string,
) {
  const agent = request.agent(app.getHttpServer());
  agent.set('Origin', trustedOrigin());
  await agent.post('/auth/login').send({ email, password }).expect(200);
  return agent;
}
