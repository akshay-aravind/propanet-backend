import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';

// Global so the single raw-client holder is injectable where the identity plane
// legitimately needs it (auth, onboarding). Business-scoped data must NOT use this
// directly — it goes through TenantDbService.withTenant(). See CLAUDE.md.
@Global()
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class PrismaModule {}
