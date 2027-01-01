import { BadRequestException, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { OrganizationRequest } from '../types/organization-request.js';
import { OrganizationsService } from '../services/organizations.service.js';
import { OrganizationMembershipGuard } from './organization-membership.guard.js';

describe('OrganizationMembershipGuard', () => {
  it('rejects malformed organization IDs before querying membership', async () => {
    const getMembershipForUser = vi.fn();
    const organizations = {
      getMembershipForUser,
    } as unknown as OrganizationsService;
    const reflector = {
      getAllAndOverride: vi.fn(),
    } as unknown as Reflector;
    const guard = new OrganizationMembershipGuard(organizations, reflector);
    const request = {
      params: { organizationId: 'not-a-uuid' },
      user: { id: 'user-id' },
    } as unknown as OrganizationRequest;
    const context = {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(getMembershipForUser).not.toHaveBeenCalled();
  });
});
