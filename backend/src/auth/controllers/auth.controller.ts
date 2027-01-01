import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AccessTokenGuard } from '../guards/access-token.guard.js';
import {
  clearAuthCookies,
  REFRESH_COOKIE_NAME,
  setAuthCookies,
} from '../services/auth.cookies.js';
import { AuthService } from '../services/auth.service.js';
import { CurrentUser } from '../decorators/current-user.decorator.js';
import { LoginDto } from '../dto/login.dto.js';
import { RegisterDto } from '../dto/register.dto.js';
import type {
  AuthenticatedUser,
  PublicUser,
} from '../types/authenticated-user.js';
import {
  AUTH_COOKIE_HEADERS,
  CLEAR_COOKIE_HEADERS,
  ApiEnvelopeResponse,
  ApiOperationDoc,
  ApiSessionCookie,
  ApiStandardErrors,
} from '../../openapi/decorators.js';
import { PublicUserDto } from '../../openapi/schemas/index.js';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ConfigService,
  ) {}

  @Post('register')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperationDoc(
    'Register a user and start a session',
    'Creates an account with an Argon2id password hash, creates an AuthSession, and sets HttpOnly access/refresh cookies. Email is trimmed and lowercased. The response body never contains tokens or password hashes.',
  )
  @ApiEnvelopeResponse({
    status: 201,
    description: 'User registered and session cookies set.',
    model: PublicUserDto,
    headers: AUTH_COOKIE_HEADERS,
    example: {
      id: '0d8f1f9a-6b8e-4c7f-9a1d-2b3c4d5e6f70',
      email: 'owner@example.test',
      name: 'Owner Example',
    },
  })
  @ApiStandardErrors(400, 403, 409, 429)
  @HttpCode(HttpStatus.CREATED)
  async register(
    @Body() body: RegisterDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PublicUser> {
    const result = await this.auth.register(
      body.email,
      body.password,
      body.name,
      getUserAgent(request),
    );
    setAuthCookies(response, this.config, result.tokens);
    return result.user;
  }

  @Post('login')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperationDoc(
    'Log in and start a session',
    'Validates credentials using Argon2id with a dummy hash for unknown accounts to reduce timing differences. Sets HttpOnly access/refresh cookies; invalid email/password return the same 401 response.',
  )
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Credentials accepted and session cookies set.',
    model: PublicUserDto,
    headers: AUTH_COOKIE_HEADERS,
    example: {
      id: '0d8f1f9a-6b8e-4c7f-9a1d-2b3c4d5e6f70',
      email: 'owner@example.test',
      name: 'Owner Example',
    },
  })
  @ApiStandardErrors(400, 401, 403, 429)
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() body: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PublicUser> {
    const result = await this.auth.login(
      body.email,
      body.password,
      getUserAgent(request),
    );
    setAuthCookies(response, this.config, result.tokens);
    return result.user;
  }

  @Post('refresh')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperationDoc(
    'Rotate the refresh token',
    'Reads the flowforge_refresh cookie, rotates the stored refresh-token digest in a transaction, and sets a fresh access/refresh cookie pair. Reusing a previously rotated token revokes the session and returns 401.',
  )
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Refresh token rotated and cookies refreshed.',
    model: PublicUserDto,
    headers: AUTH_COOKIE_HEADERS,
    example: {
      id: '0d8f1f9a-6b8e-4c7f-9a1d-2b3c4d5e6f70',
      email: 'owner@example.test',
      name: 'Owner Example',
    },
  })
  @ApiStandardErrors(401, 403, 429)
  @HttpCode(HttpStatus.OK)
  async refresh(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PublicUser> {
    const token: unknown = request.cookies?.[REFRESH_COOKIE_NAME];
    if (typeof token !== 'string') {
      throw new UnauthorizedException('Refresh token required');
    }

    const result = await this.auth.refresh(token);
    setAuthCookies(response, this.config, result.tokens);
    return result.user;
  }

  @Post('logout')
  @ApiOperationDoc(
    'Log out the current session',
    'Revokes the session identified by the refresh cookie when present and always clears both auth cookies. Requires a trusted Origin in production state-changing requests.',
  )
  @ApiResponse({
    status: 204,
    description: 'Session revoked (when present) and auth cookies cleared.',
    headers: CLEAR_COOKIE_HEADERS,
  })
  @ApiStandardErrors(403, 429)
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const token: unknown = request.cookies?.[REFRESH_COOKIE_NAME];
    try {
      if (typeof token === 'string') {
        await this.auth.logoutCurrentSession(token);
      }
    } finally {
      clearAuthCookies(response, this.config);
    }
  }

  @Post('logout-all')
  @ApiSessionCookie()
  @ApiOperationDoc(
    'Log out all sessions for the current user',
    'Requires a valid access cookie and revokes every active AuthSession for that user, then clears auth cookies.',
  )
  @ApiResponse({
    status: 204,
    description: 'All sessions revoked and auth cookies cleared.',
    headers: CLEAR_COOKIE_HEADERS,
  })
  @ApiStandardErrors(401, 403, 429)
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(AccessTokenGuard)
  async logoutAll(
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.logoutAllSessions(user.id);
    clearAuthCookies(response, this.config);
  }

  @Get('me')
  @ApiSessionCookie()
  @ApiOperationDoc(
    'Read the authenticated user profile',
    'Returns the public profile for the active access-cookie session. Access tokens and session secrets are never returned.',
  )
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Authenticated user profile.',
    model: PublicUserDto,
    example: {
      id: '0d8f1f9a-6b8e-4c7f-9a1d-2b3c4d5e6f70',
      email: 'owner@example.test',
      name: 'Owner Example',
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked access session.',
    schema: { $ref: '#/components/schemas/ErrorResponseDto' },
  })
  @ApiStandardErrors(429)
  @UseGuards(AccessTokenGuard)
  me(@CurrentUser() user: AuthenticatedUser): PublicUser {
    const { id, email, name } = user;
    return { id, email, name };
  }
}

function getUserAgent(request: Request): string | undefined {
  return request.get('user-agent')?.slice(0, 512);
}
