import { Module } from '@nestjs/common';
import { RUN_EVENT_HANDLERS } from './constants.js';
import { LoggerCallbackHandler } from './handlers/logger.callback-handler.js';
import { TracingEnrichmentHandlerFactory } from './handlers/tracing-enrichment.callback-handler.js';
import { LinearCallbackHandlerFactory } from './handlers/linear.callback-handler.js';
import { TaprootCallbackHandlerFactory } from './handlers/taproot.callback-handler.js';

@Module({
  providers: [
    LoggerCallbackHandler,
    TracingEnrichmentHandlerFactory,
    LinearCallbackHandlerFactory,
    TaprootCallbackHandlerFactory,
    {
      provide: RUN_EVENT_HANDLERS,
      useFactory: (logger: LoggerCallbackHandler) => [logger],
      inject: [LoggerCallbackHandler],
    },
  ],
  exports: [
    RUN_EVENT_HANDLERS,
    TracingEnrichmentHandlerFactory,
    LinearCallbackHandlerFactory,
    TaprootCallbackHandlerFactory,
  ],
})
export class CallbacksModule {}
