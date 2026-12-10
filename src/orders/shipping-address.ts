import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * The delivery address on the buyer's business profile, as the JSON snapshot an
 * order stores.
 *
 * Shared by checkout and by quotation acceptance: both create orders a supplier has
 * to deliver, and an order raised from an accepted quotation used to be created with
 * no address at all — leaving the supplier nowhere to ship to.
 *
 * Reads inside the caller's transaction, so the businesses RLS policy confirms the
 * profile is the caller's own. Throws when the profile has no usable address.
 */
export async function profileShippingAddress(
  tx: Prisma.TransactionClient,
  businessId: string,
): Promise<Prisma.InputJsonValue> {
  const business = await tx.business.findFirst({
    where: { id: businessId },
    select: {
      name: true,
      contactPhone: true,
      addressLine1: true,
      addressLine2: true,
      city: true,
      country: true,
      postalCode: true,
    },
  });

  if (!business?.addressLine1 || !business.city) {
    throw new BadRequestException(
      'No delivery address. Add one to your business profile, or supply one with the order.',
    );
  }

  return {
    name: business.name,
    phone: business.contactPhone,
    line1: business.addressLine1,
    line2: business.addressLine2,
    city: business.city,
    country: business.country,
    postalCode: business.postalCode,
  } as Prisma.InputJsonValue;
}
