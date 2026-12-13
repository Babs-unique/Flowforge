import { IsEnum, IsUUID, ValidateIf } from 'class-validator';
import { DependencyCondition } from '../../generated/prisma/client.js';

export class UpdateTaskDependencyDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsUUID()
  predecessorTaskId?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsUUID()
  dependentTaskId?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(DependencyCondition)
  condition?: DependencyCondition;
}
