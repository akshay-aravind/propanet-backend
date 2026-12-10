import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });
  const logger = new Logger('Bootstrap');

  configureApp(app);

  // Drain in-flight work and close the database pool on SIGTERM instead of dropping
  // connections mid-transaction. Without this a rolling deploy fails live requests.
  app.enableShutdownHooks();

  const config = app.get(ConfigService);
  const port = config.get<number>('port') ?? 4000;
  await app.listen(port);

  logger.log(
    `Propanet API listening on :${port} (${config.get<string>('nodeEnv')})`,
  );
}

void bootstrap();
