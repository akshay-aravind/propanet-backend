import { Module } from '@nestjs/common';
import { PurchaseOrdersController } from './purchase-orders.controller';
import { PlatformFulfilmentController } from './platform-fulfilment.controller';
import { PurchaseOrdersService } from './purchase-orders.service';
import { PlatformFulfilmentService } from './platform-fulfilment.service';
import { FulfilmentService } from './fulfilment.service';
import { OrderSourcingService } from './order-sourcing.service';

/**
 * The supplier side of every sale. FulfilmentService is exported: the buyer
 * cancelling an order and the buyer accepting a quote both have a purchase-order
 * consequence, and they reach it through the same service staff and suppliers use.
 */
@Module({
  controllers: [PurchaseOrdersController, PlatformFulfilmentController],
  providers: [
    PurchaseOrdersService,
    PlatformFulfilmentService,
    OrderSourcingService,
    FulfilmentService,
  ],
  exports: [FulfilmentService],
})
export class PurchaseOrdersModule {}
