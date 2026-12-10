import { Global, Module } from '@nestjs/common';
import { WorkService } from './work.service';
import { SweepsService } from './sweeps.service';
import { SchedulerService } from './scheduler.service';
import { WorkController } from './work.controller';

/**
 * Durable background work. Global so any module can enqueue work in its own
 * transaction, and so a handler registers itself with WorkService rather than this
 * module importing every feature that has background work.
 */
@Global()
@Module({
  controllers: [WorkController],
  providers: [WorkService, SweepsService, SchedulerService],
  exports: [WorkService, SweepsService],
})
export class WorkModule {}
