import { IsBoolean } from 'class-validator';

/**
 * Listing a product is a separate action from editing it — it is what makes the row
 * visible to every buyer on the platform — so it carries its own permission and its
 * own audit entry rather than riding along inside a field update.
 */
export class SetPublishedDto {
  @IsBoolean()
  published!: boolean;
}
