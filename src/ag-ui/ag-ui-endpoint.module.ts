import { Module } from '@nestjs/common';
import { ConfigModule } from '../config/config.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { AgUiController } from './ag-ui.controller.js';
import { AgUiService } from './ag-ui.service.js';

@Module({
  imports: [RunsModule, ConfigModule],
  controllers: [AgUiController],
  providers: [AgUiService],
})
export class AgUiEndpointModule {}
