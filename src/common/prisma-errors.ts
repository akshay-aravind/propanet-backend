import { Prisma } from '@prisma/client';

/** A unique-constraint violation (P2002), which a service usually wants as a 409. */
export function isUniqueViolation(
  error: unknown,
): error is Prisma.PrismaClientKnownRequestError {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

/**
 * A unique violation involving a particular column.
 *
 * The shape of `meta` differs between the native engine (`meta.target`) and driver
 * adapters (a nested `driverAdapterError` cause), and neither is part of Prisma's
 * public contract. Searching the serialized metadata for the field name works for
 * both without coupling to either.
 */
export function isUniqueViolationOn(error: unknown, field: string): boolean {
  if (!isUniqueViolation(error)) return false;
  return JSON.stringify(error.meta ?? {}).includes(field);
}
