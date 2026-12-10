import { Module } from '@nestjs/common';
import {
  PayablesController,
  PlatformPayablesController,
} from './payables.controller';
import { PayablesService } from './payables.service';

@Module({
  controllers: [PayablesController, PlatformPayablesController],
  providers: [PayablesService],
})
export class PayablesModule {}
