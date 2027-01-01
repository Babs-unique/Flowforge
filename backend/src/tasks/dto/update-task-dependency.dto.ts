import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsUUID, ValidateIf } from 'class-validator';
import { DependencyCondition } from '../../generated/prisma/client.js';

export class UpdateTaskDependencyDto {
  @ApiPropertyOptional({
    description: 'Predecessor task definition ID in the same version.',
    format: 'uuid',
    example: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsUUID()
  predecessorTaskId?: string;

  @ApiPropertyOptional({
    description: 'Dependent task definition ID in the same version.',
    format: 'uuid',
    example: 'd3e4f5a6-b7c8-4d9e-8f0a-1b2c3d4e5f60',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsUUID()
  dependentTaskId?: string;

  @ApiPropertyOptional({
    description: 'Condition under which the dependent task is selected.',
    enum: DependencyCondition,
    example: DependencyCondition.SUCCESS,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(DependencyCondition)
  condition?: DependencyCondition;
}
