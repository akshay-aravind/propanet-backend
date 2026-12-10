import { Module } from '@nestjs/common';
import { InvoicesController } from './invoices.controller';
import { PlatformInvoicesController } from './platform-invoices.controller';
import { InvoicesService } from './invoices.service';

// Tenant reads and staff writes go through the same service, so what a buyer sees
// and what staff recorded cannot drift apart.
@Module({
  controllers: [InvoicesController, PlatformInvoicesController],
  providers: [InvoicesService],
})
export class InvoicesModule {}
