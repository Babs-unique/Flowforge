import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateExecutionDto } from './create-execution.dto.js';

describe('CreateExecutionDto', () => {
  it('accepts JSON object input without a client-selected version', async () => {
    const dto = plainToInstance(CreateExecutionDto, {
      input: { orderId: 'order-42' },
    });

    await expect(
      validate(dto, { whitelist: true, forbidNonWhitelisted: true }),
    ).resolves.toHaveLength(0);
  });

  it('rejects a client-supplied workflow version ID', async () => {
    const dto = plainToInstance(CreateExecutionDto, {
      workflowVersionId: 'client-selected-version',
    });

    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    expect(errors.map(({ property }) => property)).toContain(
      'workflowVersionId',
    );
  });

  it('rejects non-object execution input', async () => {
    const dto = plainToInstance(CreateExecutionDto, { input: [] });

    await expect(validate(dto)).resolves.toHaveLength(1);
  });
});
