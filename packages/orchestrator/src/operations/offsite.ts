import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, mkdtemp, open, rm, link, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { inspectBackupFile } from './backupFiles.js';

export interface Store {
  provider: string;
  put(name: string, file: string): Promise<void>;
  get(name: string, file: string): Promise<void>;
}
export function providers(env = process.env) {
  return ['s3', 'oss'].filter((name) => env['RP_' + name.toUpperCase() + '_BUCKET']);
}
export function offsiteKey() {
  const hex = process.env.RP_BACKUP_KEY;
  if (!hex || !/^[a-f0-9]{64}$/i.test(hex) || hex.toLowerCase() === process.env.RP_SECRET_KEY?.toLowerCase())
    throw Error('Separate RP_BACKUP_KEY required');
  return Buffer.from(hex, 'hex');
}
export async function objectStore(provider: string): Promise<Store> {
  if (!providers().includes(provider)) throw Error('Storage disabled');
  const bucket = process.env['RP_' + provider.toUpperCase() + '_BUCKET']!;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw Error('Bucket name invalid');
  if (provider === 'oss') {
    const { default: OSS } = await import('ali-oss');
    const region = process.env.RP_OSS_REGION;
    if (
      !region ||
      !/^oss-[a-z0-9-]+$/.test(region) ||
      !process.env.OSS_ACCESS_KEY_ID ||
      !process.env.OSS_ACCESS_KEY_SECRET
    )
      throw Error('OSS configuration missing');
    const client = new OSS({
      secure: true,
      region,
      bucket,
      accessKeyId: process.env.OSS_ACCESS_KEY_ID,
      accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET,
      ...(process.env.OSS_SESSION_TOKEN ? { stsToken: process.env.OSS_SESSION_TOKEN } : {}),
    });
    return {
      provider,
      async put(key, path) {
        await client.multipartUpload(key, path, { partSize: 16 * 1024 ** 2, parallel: 2 });
      },
      async get(key, path) {
        const { stream } = await client.getStream(key);
        await pipeline(stream, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
      },
    };
  }
  const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3');
  const { Upload } = await import('@aws-sdk/lib-storage');
  const endpoint = process.env.RP_S3_ENDPOINT;
  if (endpoint && new URL(endpoint).protocol !== 'https:') throw Error('HTTPS required');
  const client = new S3Client({
    region: process.env.AWS_REGION || 'us-east-1',
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
  });
  return {
    provider,
    async put(Key, path) {
      await new Upload({
        client,
        params: { Key, Bucket: bucket, Body: createReadStream(path) },
        partSize: 16 * 1024 ** 2,
        queueSize: 2,
      }).done();
    },
    async get(Key, path) {
      const { Body } = await client.send(new GetObjectCommand({ Key, Bucket: bucket }));
      if (!Body) throw Error('Empty response');
      await pipeline(Body as NodeJS.ReadableStream, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
    },
  };
}

const magic = Buffer.from('RPB1');
export async function retrieve(store: Store, key: Buffer, name: string, destination: string) {
  const match = /^relay-panel\/(pg|pglite)\/([a-f0-9]{64})\.rpb$/.exec(name);
  if (!match) throw Error('Invalid backup reference');
  const tmp = await mkdtemp(join(dirname(destination), '.receive-'));
  try {
    const archive = join(tmp, 'cipher'),
      plain = join(tmp, 'plain');
    await store.get(name, archive);
    const size = (await stat(archive)).size;
    if (size <= 32) throw Error('Invalid archive');
    const file = await open(archive, 'r');
    const header = Buffer.alloc(16),
      tag = Buffer.alloc(16);
    try {
      await file.read(header, 0, 16, 0);
      await file.read(tag, 0, 16, size - 16);
    } finally {
      await file.close();
    }
    if (!header.subarray(0, 4).equals(magic)) throw Error('Invalid format');
    const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(4));
    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(tag);
    await pipeline(
      createReadStream(archive, { start: 16, end: size - 17 }),
      decipher,
      createWriteStream(plain, { flags: 'wx', mode: 0o600 }),
    );
    if ((await inspectBackupFile(plain, AbortSignal.timeout(600000))).sha256 !== match[2])
      throw Error('Digest mismatch');
    await link(plain, destination);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function replicate(store: Store, key: Buffer, source: string, kind: string, sha: string) {
  if ((await inspectBackupFile(source, AbortSignal.timeout(600000))).sha256 !== sha)
    throw Error('Source digest mismatch');
  const name = 'relay-panel/' + kind + '/' + sha + '.rpb';
  const tmp = await mkdtemp(join(dirname(source), '.upload-'));
  try {
    const archive = join(tmp, 'encrypted'),
      iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(name));
    const file = createWriteStream(archive, { mode: 0o600, flags: 'wx' });
    file.write(Buffer.concat([magic, iv]));
    await pipeline(createReadStream(source), cipher, file);
    await appendFile(archive, cipher.getAuthTag());
    await store.put(name, archive);
    await retrieve(store, key, name, join(tmp, 'check'));
    return { provider: store.provider, name, verified: true };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
