import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ListWorkflowsDto, MAX_WORKFLOW_PAGE } from './list-workflows.dto.js';

describe('ListWorkflowsDto', () => {
  it('accepts page 1 and transforms query pagination values to numbers', async () => {
    const dto = plainToInstance(ListWorkflowsDto, {
      page: '1',
      limit: '100',
    });

    expect(dto.page).toBe(1);
    expect(dto.limit).toBe(100);
    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('rejects pages above the cap so their offset stays within Prisma integer range', async () => {
    const dto = plainToInstance(ListWorkflowsDto, {
      page: String(MAX_WORKFLOW_PAGE + 1),
      limit: '100',
    });

    const errors = await validate(dto);
    expect(errors.map((error) => error.property)).toContain('page');
  });

  it('rejects non-finite page values', async () => {
    const dto = plainToInstance(ListWorkflowsDto, { page: 'Infinity' });

    const errors = await validate(dto);
    expect(errors.map((error) => error.property)).toContain('page');
  });
});
