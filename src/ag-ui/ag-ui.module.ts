import { Global, Module } from '@nestjs/common';
import { AgUiStreamsService } from './ag-ui-streams.service.js';
import { AgUiCallbackHandlerFactory } from './ag-ui.callback-handler.js';

/** What a run needs to answer in AG-UI; the endpoint is AgUiEndpointModule. */
@Global()
@Module({
  providers: [AgUiStreamsService, AgUiCallbackHandlerFactory],
  exports: [AgUiStreamsService, AgUiCallbackHandlerFactory],
})
export class AgUiModule {}
