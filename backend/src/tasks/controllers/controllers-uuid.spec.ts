import { BadRequestException, ParseUUIDPipe } from '@nestjs/common';
import 'reflect-metadata';
import { TaskDependenciesController } from './task-dependencies.controller.js';
import { TasksController } from './tasks.controller.js';
import { WorkflowsController } from '../../workflows/controllers/workflows.controller.js';
import { ExecutionsController } from '../../executions/controllers/executions.controller.js';
import { OrganizationsController } from '../../organizations/controllers/organizations.controller.js';

const controllerMethods = [
  [TasksController, 'create'],
  [TasksController, 'list'],
  [TasksController, 'get'],
  [TasksController, 'update'],
  [TasksController, 'remove'],
  [TaskDependenciesController, 'create'],
  [TaskDependenciesController, 'update'],
  [TaskDependenciesController, 'delete'],
  [WorkflowsController, 'createVersion'],
  [WorkflowsController, 'publish'],
  [WorkflowsController, 'getVersion'],
  [ExecutionsController, 'create'],
  [OrganizationsController, 'get'],
  [OrganizationsController, 'update'],
  [OrganizationsController, 'listMembers'],
  [OrganizationsController, 'changeRole'],
  [OrganizationsController, 'leave'],
  [OrganizationsController, 'removeMember'],
] as const;

describe('UUID route parameter validation', () => {
  it.each(controllerMethods)(
    '%s.%s rejects malformed UUID route parameters before service execution',
    async (controller, method) => {
      const metadata = Reflect.getMetadata(
        '__routeArguments__',
        controller,
        method,
      ) as Record<string, { data?: string; pipes?: unknown[] }> | undefined;
      const routeParameters = Object.values(metadata ?? {}).filter(
        (argument) => typeof argument.data === 'string',
      );

      expect(routeParameters.length).toBeGreaterThan(0);
      for (const parameter of routeParameters) {
        const uuidPipeDefinition = parameter.pipes?.find(
          (pipe) => pipe === ParseUUIDPipe || pipe instanceof ParseUUIDPipe,
        );
        expect(uuidPipeDefinition).toBeDefined();
        if (!uuidPipeDefinition) {
          throw new Error(
            `Missing ParseUUIDPipe for ${controller.name}.${method}`,
          );
        }
        const uuidPipe =
          uuidPipeDefinition === ParseUUIDPipe
            ? new ParseUUIDPipe()
            : uuidPipeDefinition;

        await expect(
          uuidPipe.transform('malformed-id', {
            type: 'param',
            data: parameter.data,
            metatype: String,
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
    },
  );
});
