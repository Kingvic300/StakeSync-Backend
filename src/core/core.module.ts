import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service.js';
import { CacheService } from './cache.service.js';
import { CryptoService } from './crypto.service.js';
import { FilesController } from './files.controller.js';
import { LogsService } from './logs/logs.service.js';
import { BlockedIpsController } from './security/blocked-ips.controller.js';
import { IpBlocklistService } from './security/ip-blocklist.service.js';
import { SettingsService } from './settings.service.js';
import { StorageService } from './storage.service.js';

@Global()
@Module({
  controllers: [FilesController, BlockedIpsController],
  providers: [AuditService, CacheService, CryptoService, SettingsService, StorageService, LogsService, IpBlocklistService],
  exports: [AuditService, CacheService, CryptoService, SettingsService, StorageService, LogsService, IpBlocklistService],
})
export class CoreModule {}
