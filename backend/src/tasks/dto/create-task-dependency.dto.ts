import { IsEnum, IsUUID, ValidateIf } from 'class-validator';
import { DependencyCondition } from '../../generated/prisma/client.js';

export class CreateTaskDependencyDto {
  @IsUUID()
  predecessorTaskId!: string;

  @IsUUID()
  dependentTaskId!: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(DependencyCondition)
  condition?: DependencyCondition;
}
