import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { randomToken } from '../common/crypto.js';

const ALLOWED = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/heic', 'heic'],
]);

/**
 * Uploaded files (proof photos, dispute evidence, banners, avatars).
 * local: disk, for development. s3: any S3-compatible store; Cloudflare R2's free tier fits well.
 */
@Injectable()
export class StorageService {
  private readonly driver: 'local' | 's3';
  private readonly dir: string;
  private readonly s3?: S3Client;
  private readonly bucket?: string;
  private readonly publicUrl?: string;
  private readonly apiUrl: string;

  constructor(config: ConfigService) {
    this.driver = config.get('storage.driver') ?? 'local';
    this.dir = config.get('storage.localDir') ?? 'uploads';
    this.publicUrl = config.get('storage.publicUrl');
    this.apiUrl = config.get('apiUrl') ?? '';
    if (this.driver === 's3') {
      const s3 = config.get('storage.s3');
      this.bucket = s3.bucket;
      this.s3 = new S3Client({
        endpoint: s3.endpoint,
        region: s3.region,
        credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey },
      });
    }
  }

  static isAllowed(mime: string) {
    return ALLOWED.has(mime);
  }

  async put(folder: string, data: Buffer, mime: string) {
    const ext = ALLOWED.get(mime);
    if (!ext) throw new Error(`Unsupported file type ${mime}`);
    const key = `${folder}/${new Date().toISOString().slice(0, 10)}/${randomToken(12)}.${ext}`;
    if (this.s3) {
      await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data, ContentType: mime }));
    } else {
      const path = this.localPath(key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data);
    }
    return key;
  }

  async get(key: string): Promise<Buffer> {
    if (this.s3) {
      const out = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return Buffer.from(await out.Body!.transformToByteArray());
    }
    return readFile(this.localPath(key));
  }

  /** Deletes a file. Already gone counts as done. */
  async remove(key: string) {
    if (this.s3) {
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
      return;
    }
    await unlink(this.localPath(key)).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
  }

  /** The key behind one of our own public URLs; null for anything else, like a Google profile photo. */
  keyFromUrl(url: string) {
    const bases = [this.publicUrl?.replace(/\/$/, ''), `${this.apiUrl}/api/files`].filter(Boolean) as string[];
    const base = bases.find((b) => url.startsWith(`${b}/`));
    const key = base ? url.slice(base.length + 1) : null;
    return key?.startsWith('public/') && !key.includes('..') ? key : null;
  }

  /** Public files (banners, avatars). Proof and evidence are served through authorised endpoints instead. */
  url(key: string) {
    if (this.publicUrl) return `${this.publicUrl.replace(/\/$/, '')}/${key}`;
    return `${this.apiUrl}/api/files/${key}`;
  }

  private localPath(key: string) {
    const path = normalize(join(this.dir, key));
    if (!path.startsWith(normalize(this.dir))) throw new Error('Invalid key');
    return path;
  }
}
