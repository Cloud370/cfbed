import crypto from 'node:crypto';
import { decodeMetadataValue, encodeMetadataValue } from '../shared/validation.js';
import type { R2DirectConfig } from './config.js';
import { CliError } from './config.js';

export interface S3ObjectSummary {
  key: string;
  size: number;
  etag: string;
  lastModified: string;
}

export interface S3HeadResult {
  key: string;
  size: number;
  etag: string;
  contentType: string;
  lastModified: string;
  customMetadata: Record<string, string>;
}

export interface S3ListResult {
  objects: S3ObjectSummary[];
  truncated: boolean;
  nextContinuationToken?: string;
}

function sha256HexSync(data: string | Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSync(key: string | Buffer, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

export function encodeRfc3986(input: string): string {
  return encodeURIComponent(input).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function encodeS3Path(key: string): string {
  return key
    .split('/')
    .map((seg) => encodeRfc3986(seg))
    .join('/');
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, '&');
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`);
  const match = re.exec(xml);
  return match ? decodeXmlEntities(match[1]!) : undefined;
}

export function parseListObjectsV2Xml(xml: string): S3ListResult {
  const objects: S3ObjectSummary[] = [];
  const itemRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(xml)) !== null) {
    const block = match[1]!;
    const key = extractXmlTag(block, 'Key');
    if (!key) continue;
    const size = Number(extractXmlTag(block, 'Size') || 0);
    const etag = extractXmlTag(block, 'ETag') || '';
    const lastModified = extractXmlTag(block, 'LastModified') || new Date().toISOString();
    objects.push({ key, size, etag, lastModified });
  }
  const truncated = extractXmlTag(xml, 'IsTruncated') === 'true';
  const nextContinuationToken = extractXmlTag(xml, 'NextContinuationToken');
  return { objects, truncated, nextContinuationToken };
}

export function signAwsV4Request(params: {
  method: string;
  url: URL;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  service?: string;
  now?: Date;
}): Record<string, string> {
  const region = params.region ?? 'auto';
  const service = params.service ?? 's3';
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256HexSync(params.body ?? '');

  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    if (v === undefined) continue;
    normalizedHeaders[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  }
  normalizedHeaders['host'] = params.url.host;
  normalizedHeaders['x-amz-date'] = amzDate;
  normalizedHeaders['x-amz-content-sha256'] = payloadHash;

  const sortedHeaderKeys = Object.keys(normalizedHeaders).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${normalizedHeaders[k]}\n`)
    .join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const queryPairs: Array<[string, string]> = [];
  params.url.searchParams.forEach((value, key) => {
    queryPairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  });
  queryPairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalUri =
    params.url.pathname === '/'
      ? '/'
      : '/' +
        params.url.pathname
          .slice(1)
          .split('/')
          .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
          .join('/');

  const canonicalRequest = [
    params.method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256HexSync(canonicalRequest),
  ].join('\n');

  const kDate = hmacSync(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSync(kDate, region);
  const kService = hmacSync(kRegion, service);
  const kSigning = hmacSync(kService, 'aws4_request');
  const signature = crypto
    .createHmac('sha256', kSigning)
    .update(stringToSign, 'utf8')
    .digest('hex');

  normalizedHeaders['authorization'] =
    `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return normalizedHeaders;
}

/**
 * 零第三方依赖的 Cloudflare R2 S3 直连客户端（纯客户端模式，不消耗 Worker 请求数）。
 */
export class R2S3Client {
  private readonly baseEndpoint: string;

  constructor(private readonly cfg: R2DirectConfig) {
    this.baseEndpoint = (
      cfg.endpoint || `https://${cfg.accountId}.r2.cloudflarestorage.com`
    ).replace(/\/+$/, '');
  }

  private buildUrl(key?: string, query?: Record<string, string | undefined>): URL {
    const bucketSeg = encodeRfc3986(this.cfg.bucket);
    const pathPart = key ? `/${bucketSeg}/${encodeS3Path(key)}` : `/${bucketSeg}`;
    const url = new URL(`${this.baseEndpoint}${pathPart}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== '') {
          url.searchParams.set(k, v);
        }
      }
    }
    return url;
  }

  private async send(
    method: string,
    key: string | undefined,
    opts?: {
      query?: Record<string, string | undefined>;
      headers?: Record<string, string>;
      body?: Uint8Array | string;
      allow404?: boolean;
    },
  ): Promise<Response> {
    const url = this.buildUrl(key, opts?.query);
    const signedHeaders = signAwsV4Request({
      method,
      url,
      headers: opts?.headers,
      body: opts?.body,
      accessKeyId: this.cfg.accessKeyId,
      secretAccessKey: this.cfg.secretAccessKey,
    });
    // fetch 自动设置 Host，删掉手动 host 头避免某些 runtime 拒绝
    const { host: _host, ...fetchHeaders } = signedHeaders;
    const bodyInit =
      opts?.body instanceof Uint8Array
        ? Buffer.from(opts.body)
        : opts?.body;

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: fetchHeaders,
        body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : bodyInit,
      });
    } catch (err) {
      throw new CliError(`R2 network request failed: ${(err as Error).message}`, 3);
    }

    if (!res.ok && !(opts?.allow404 && res.status === 404)) {
      const errText = await res.text().catch(() => '');
      const code = extractXmlTag(errText, 'Code');
      const msg = extractXmlTag(errText, 'Message');
      throw new CliError(
        `R2 ${method} failed (${res.status}): ${code ? `${code}: ` : ''}${msg || errText.slice(0, 200) || res.statusText}`,
        3,
      );
    }

    return res;
  }

  async putObject(
    key: string,
    body: Uint8Array | string,
    contentType: string,
    customMetadata: Record<string, string> = {},
  ): Promise<{ etag: string; size: number }> {
    const headers: Record<string, string> = {
      'content-type': contentType,
    };
    for (const [k, v] of Object.entries(customMetadata)) {
      if (v !== undefined && v !== '') {
        headers[`x-amz-meta-${k.toLowerCase()}`] = encodeMetadataValue(v);
      }
    }
    const res = await this.send('PUT', key, { headers, body });
    const size = typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : body.byteLength;
    return {
      etag: res.headers.get('etag') || '',
      size,
    };
  }

  async getObjectText(key: string): Promise<string | null> {
    const res = await this.send('GET', key, { allow404: true });
    if (res.status === 404) return null;
    return res.text();
  }

  async headObject(key: string): Promise<S3HeadResult | null> {
    const res = await this.send('HEAD', key, { allow404: true });
    if (res.status === 404) return null;
    const customMetadata: Record<string, string> = {};
    res.headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (lower.startsWith('x-amz-meta-')) {
        customMetadata[lower.slice('x-amz-meta-'.length)] = decodeMetadataValue(value) ?? value;
      }
    });
    return {
      key,
      size: Number(res.headers.get('content-length') || 0),
      etag: res.headers.get('etag') || '',
      contentType: res.headers.get('content-type') || 'application/octet-stream',
      lastModified: res.headers.get('last-modified') || new Date().toISOString(),
      customMetadata,
    };
  }

  async listObjectsV2(opts?: {
    prefix?: string;
    cursor?: string;
    limit?: number;
  }): Promise<S3ListResult> {
    const res = await this.send('GET', undefined, {
      query: {
        'list-type': '2',
        prefix: opts?.prefix,
        'continuation-token': opts?.cursor,
        'max-keys': opts?.limit ? String(opts.limit) : undefined,
      },
    });
    const xml = await res.text();
    return parseListObjectsV2Xml(xml);
  }

  async copyObject(
    sourceKey: string,
    destKey: string,
    contentType: string,
    customMetadata: Record<string, string> = {},
  ): Promise<void> {
    const headers: Record<string, string> = {
      'x-amz-copy-source': `/${encodeRfc3986(this.cfg.bucket)}/${encodeS3Path(sourceKey)}`,
      'x-amz-metadata-directive': 'REPLACE',
      'content-type': contentType,
    };
    for (const [k, v] of Object.entries(customMetadata)) {
      if (v !== undefined && v !== '') {
        headers[`x-amz-meta-${k.toLowerCase()}`] = encodeMetadataValue(v);
      }
    }
    await this.send('PUT', destKey, { headers });
  }

  async deleteObject(key: string): Promise<void> {
    await this.send('DELETE', key);
  }
}
