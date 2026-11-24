import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ENTITIES } from './entities.js';
import { MIGRATIONS } from './migrations/index.js';
import { SnakeNamingStrategy } from './naming.strategy.js';

/** Connection plus every repository, available to all modules. */
@Global()
@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'postgres',
        url: config.getOrThrow<string>('database.url'),
        entities: ENTITIES,
        namingStrategy: new SnakeNamingStrategy(),
        // Schema changes go through migrations. DB_SYNC=true is for throwaway local databases only.
        synchronize: config.get<boolean>('database.sync') ?? false,
        migrations: MIGRATIONS,
        migrationsRun: !config.get<boolean>('database.sync'),
        // A connection that stalls shouldn't hang a request: fail it within 15 s, and keep idle sockets
        // alive so the hosted pooler doesn't drop them between requests.
        extra: { connectionTimeoutMillis: 15_000, keepAlive: true },
      }),
    }),
    TypeOrmModule.forFeature(ENTITIES),
  ],
  exports: [TypeOrmModule],
})
export class DatabaseModule {}
