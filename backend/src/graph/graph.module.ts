import { Module } from '@nestjs/common';
import { GraphService } from './graph.service.js';

@Module({
  providers: [GraphService],
})
export class GraphModule {}
