import { Global, Module } from '@nestjs/common';
import { TaprootService } from './taproot.service.js';

@Global()
@Module({
  providers: [TaprootService],
  exports: [TaprootService],
})
export class TaprootModule {}
