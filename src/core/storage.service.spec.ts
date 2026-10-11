import { ConfigService } from '@nestjs/config';
import { StorageService } from './storage.service.js';

describe('StorageService.keyFromUrl', () => {
  const storage = new StorageService(new ConfigService({ apiUrl: 'https://api.stakesync.app', storage: { driver: 'local', localDir: 'uploads' } }));

  it('maps our own public URLs back to their key', () => {
    expect(storage.keyFromUrl('https://api.stakesync.app/api/files/public/avatars/2026-10-11/abc.webp')).toBe('public/avatars/2026-10-11/abc.webp');
  });

  it('never touches files it does not own', () => {
    expect(storage.keyFromUrl('https://lh3.googleusercontent.com/a/photo.jpg')).toBeNull();
    expect(storage.keyFromUrl('https://api.stakesync.app/api/files/proof/2026-10-11/x.jpg')).toBeNull();
    expect(storage.keyFromUrl('https://api.stakesync.app/api/files/public/../proof/x.jpg')).toBeNull();
    expect(storage.keyFromUrl('https://api.stakesync.app.evil.com/api/files/public/a.webp')).toBeNull();
  });
});
