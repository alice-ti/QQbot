import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppModule } from './app.module.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });

  // 从 dist 目录向上两级到父目录，然后进入 download 目录
  app.useStaticAssets(join(__dirname, '..', '..', '..', 'download'), {
    prefix: '/images/', // 静态文件访问前缀
  });

  app.setGlobalPrefix('api'); // 配置全局前缀
  app.enableShutdownHooks();
  const configService = app.get(ConfigService);
  await app.listen(
    configService.get<number>('app.port') ?? 3000,
    configService.get<string>('app.host') ?? '0.0.0.0',
  );
}
bootstrap();
