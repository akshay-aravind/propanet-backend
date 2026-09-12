import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // Security headers.
  app.use(helmet());

  const config = app.get(ConfigService);

  // Browser SPA access. Origins are an explicit allow-list from config (default: the
  // Vite dev server). Auth is Bearer-token, so we don't enable credentialed cookies.
  app.enableCors({
    origin: config.get<string[]>('corsOrigins'),
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  // Validate and shape every request body/query/param before it reaches a handler.
  // whitelist + forbidNonWhitelisted strip/deny unexpected fields; transform enables
  // DTO type coercion (e.g. numeric query params).
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );

  const port = config.get<number>('port') ?? 4000;
  await app.listen(port);
}
void bootstrap();
