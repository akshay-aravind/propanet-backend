import { Module } from '@nestjs/common';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { OrderReviewsService } from './order-reviews.service';
import { PurchaseOrdersModule } from '../purchase-orders/purchase-orders.module';

// Imports the purchase-orders module for FulfilmentService: a buyer cancelling an
// order cancels its purchase order in the same transaction.
@Module({
  imports: [PurchaseOrdersModule],
  controllers: [OrdersController],
  providers: [OrdersService, OrderReviewsService],
})
export class OrdersModule {}
