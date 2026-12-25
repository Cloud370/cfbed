import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { CfbedBackend } from '../src/cli/backend.js';
import { maybeTransformImage } from '../src/cli/image.js';
import { runCli } from '../src/cli/index.js';
import { R2S3Client, parseListObjectsV2Xml, signAwsV4Request } from '../src/cli/r2-s3.js';
import { parseJsonc } from '../src/cli/setup.js';

describe('cli/r2-s3 & helpers', () => {
  it('signs AWS Signature V4 requests deterministically for R2', () => {
    const headers = signAwsV4Request({
      method: 'PUT',
      url: new URL('https://acc123.r2.cloudflarestorage.com/cfbed-media/blog/hello%20world.webp'),
      headers: { 'Content-Type': 'image/webp', 'x-amz-meta-visibility': 'public' },
      body: 'payload',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETKEYEXAMPLE',
      now: new Date('2026-12-25T00:00:00.000Z'),
    });

    expect(headers['x-amz-date']).toBe('20261225T000000Z');
    expect(headers['authorization']).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261225\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-meta-visibility, Signature=[a-f0-9]{64}$/,
    );
  });

  it('parses S3 ListObjectsV2 XML including XML entities', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <ListBucketResult>
        <IsTruncated>true</IsTruncated>
        <NextContinuationToken>tok&amp;123</NextContinuationToken>
        <Contents>
          <Key>blog/a&amp;b.webp</Key>
          <LastModified>2026-12-25T01:02:03.000Z</LastModified>
          <ETag>&quot;abc123&quot;</ETag>
          <Size>4096</Size>
        </Contents>
      </ListBucketResult>`;
    const parsed = parseListObjectsV2Xml(xml);
    expect(parsed.truncated).toBe(true);
    expect(parsed.nextContinuationToken).toBe('tok&123');
    expect(parsed.objects).toEqual([
      {
        key: 'blog/a&b.webp',
        size: 4096,
        etag: '"abc123"',
        lastModified: '2026-12-25T01:02:03.000Z',
      },
    ]);
  });

  it('parses JSONC without corrupting https:// strings', () => {
    const src = `{
      // line comment
      "url": "https://img.example.com",
      /* block comment */
      "list": [1, 2,],
    }`;
    expect(parseJsonc(src)).toEqual({ url: 'https://img.example.com', list: [1, 2] });
  });

  it('converts PNG to WebP while skipping GIF and MP4 untouched', async () => {
    const pngBuf = await sharp({
      create: { width: 32, height: 32, channels: 4, background: { r: 212, g: 84, b: 42, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const converted = await maybeTransformImage(
      { data: new Uint8Array(pngBuf), filename: 'shot.png', contentType: 'image/png' },
      { format: 'webp', quality: 80, maxWidth: 16 },
    );
    expect(converted.transformed).toBe(true);
    expect(converted.contentType).toBe('image/webp');
    expect(converted.filename).toBe('shot.webp');

    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    const gifRes = await maybeTransformImage(
      { data: gifBytes, filename: 'demo.gif', contentType: 'image/gif' },
      { format: 'webp' },
    );
    expect(gifRes.transformed).toBe(false);
    expect(gifRes.filename).toBe('demo.gif');

    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    const mp4Res = await maybeTransformImage(
      { data: mp4Bytes, filename: 'demo.mp4', contentType: 'video/mp4' },
      { format: 'webp' },
    );
    expect(mp4Res.transformed).toBe(false);
    expect(mp4Res.filename).toBe('demo.mp4');
  });

  it('rejects missing bucket 404 on listObjectsV2 and fails before R2 write when publicBaseUrl is missing', async () => {
    const origFetch = globalThis.fetch;
    let putCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'PUT') putCalls++;
      return new Response('<Error><Code>NoSuchBucket</Code><Message>Missing bucket</Message></Error>', {
        status: 404,
      });
    }) as typeof fetch;

    try {
      const client = new R2S3Client({
        accountId: 'acc1',
        bucket: 'missing-bucket',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
      });
      await expect(client.listObjectsV2({ limit: 1 })).rejects.toThrow(/NoSuchBucket/);

      const backend = new CfbedBackend({
        name: 'r2only',
        mode: 'r2',
        r2: {
          accountId: 'acc1',
          bucket: 'cfbed-media',
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
        },
      });
      await expect(
        backend.upload({
          data: new Uint8Array([1, 2, 3]),
          filename: '截图.png',
          contentType: 'image/png',
        }),
      ).rejects.toThrow(/public-url/i);
      expect(putCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('decodes x-amz-meta on HEAD and avoids double-encoding Chinese metadata on CopyObject', async () => {
    const origFetch = globalThis.fetch;
    let copiedMetaHeader = '';
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'content-length': '12',
            'content-type': 'image/png',
            etag: '"e1"',
            'x-amz-meta-original_name': encodeURIComponent('中文截图.png'),
          },
        });
      }
      if (method === 'PUT') {
        const hdrs = init?.headers as Record<string, string>;
        copiedMetaHeader = hdrs['x-amz-meta-original_name'] || '';
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    try {
      const client = new R2S3Client({
        accountId: 'acc1',
        bucket: 'cfbed-media',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
      });
      const head = await client.headObject('blog/a.png');
      expect(head?.customMetadata.original_name).toBe('中文截图.png');
      await client.copyObject('blog/a.png', 'archive/a.png', 'image/png', head!.customMetadata);
      expect(copiedMetaHeader).toBe(encodeURIComponent('中文截图.png'));
      expect(decodeURIComponent(copiedMetaHeader)).toBe('中文截图.png');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('cli profile & offline sign', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfbed-cli-test-'));
  const cfgPath = path.join(tmpDir, 'config.json');

  afterEach(() => {
    delete process.env.CFBED_CONFIG;
    if (fs.existsSync(cfgPath)) fs.unlinkSync(cfgPath);
  });

  it('stores named profiles with 0600 permissions and signs URLs offline when signingSecret is configured', async () => {
    process.env.CFBED_CONFIG = cfgPath;
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;

    try {
      await runCli([
        'profile',
        'add',
        'blog',
        '--url',
        'https://img.example.com',
        '--token',
        'custom-admin-pass',
        '--signing-secret',
        'explicit-signing-secret',
        '--json',
      ]);
      const mode = fs.statSync(cfgPath).mode & 0o777;
      expect(mode).toBe(0o600);

      chunks.length = 0;
      await runCli(['sign', 'private/demo.mp4', '--ttl', '2h', '--json']);
      const signed = JSON.parse(chunks.join('')) as {
        ok: boolean;
        url: string;
        offline: boolean;
        ttlSeconds: number;
      };
      expect(signed.ok).toBe(true);
      expect(signed.offline).toBe(true);
      expect(signed.ttlSeconds).toBe(7200);
      expect(signed.url).toMatch(/^https:\/\/img\.example\.com\/private\/demo\.mp4\?exp=\d+&sig=/);
    } finally {
      process.stdout.write = origWrite;
    }
  });
});
