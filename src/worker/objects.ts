import {
  INTERNAL_PREFIX,
  MAX_UPLOAD_BYTES,
} from '../shared/constants.js';
import {
  parseDurationSeconds,
  signObjectPath,
  verifyObjectSignature,
} from '../shared/signing.js';
import type {
  AuthActor,
  ObjectItem,
  ObjectVisibility,
  PolicyConfig,
} from '../shared/types.js';
import {
  buildPublicUrl,
  buildShortUrl,
  computeMovedKeyForGroup,
  decodeMetadataValue,
  detectMimeType,
  encodeMetadataValue,
  encodePathSegments,
  extractGroupFromKey,
  generateObjectKey,
  isKeyInPrivatePrefix,
  isSafeInlineMime,
  matchesReferer,
  normalizeObjectKey,
  normalizePrefix,
} from '../shared/validation.js';
import {
  authenticateRequest,
  constrainPrefixForActor,
  isKeyAllowedForActor,
} from './auth.js';
import {
  errorResponse,
  getDefaultCache,
  jsonResponse,
  purgeEdgeCache,
  resolvePublicBaseUrl,
  resolveSigningSecret,
  type WorkerEnv,
} from './env.js';
import { createShortLinkInternal } from './links.js';
import {
  computePrefixBytes,
  getMediaCacheEpoch,
  invalidateMediaCache,
  summarizeListedObjects,
} from './stats.js';

interface CachedListedObject {
  key: string;
  size: number;
  etag: string;
  httpEtag?: string;
  uploaded: Date;
  contentType: string;
  visibility: ObjectVisibility;
  disabled: boolean;
  owner: string;
  originalName?: string;
}

interface ObjectListCacheEntry {
  bucket: R2Bucket;
  epoch: number;
  objects: CachedListedObject[];
  truncated: boolean;
  nextCursor: string | null;
  expiresAt: number;
}

const OBJECT_LIST_CACHE_TTL_MS = 15_000;
const MAX_OBJECT_LIST_CACHE_SCOPES = 6;
const MAX_OBJECT_LIST_CACHE_ITEMS = 10_000;
const MAX_PAGE_SCAN_BATCHES = 20;

const objectListCache = new Map<string, ObjectListCacheEntry>();

async function listAllObjectsForPrefix(
  bucket: R2Bucket,
  effectivePrefix: string,
  forceFresh = false,
): Promise<{ objects: CachedListedObject[]; truncated: boolean; nextCursor: string | null }> {
  const now = Date.now();
  const epoch = getMediaCacheEpoch();
  const cached = objectListCache.get(effectivePrefix);
  if (
    !forceFresh &&
    cached &&
    cached.bucket === bucket &&
    cached.epoch === epoch &&
    cached.expiresAt > now
  ) {
    return {
      objects: cached.objects,
      truncated: cached.truncated,
      nextCursor: cached.nextCursor,
    };
  }

  const objects: CachedListedObject[] = [];
  let cursor: string | undefined;
  let truncated = false;
  let scanNextCursor: string | null = null;

  for (let batch = 0; batch < MAX_PAGE_SCAN_BATCHES; batch++) {
    const listed = await bucket.list({
      prefix: effectivePrefix || undefined,
      limit: 1000,
      cursor,
      include: ['httpMetadata', 'customMetadata'],
    } as R2ListOptions);

    for (const obj of listed.objects) {
      if (obj.key.startsWith(INTERNAL_PREFIX)) continue;
      const meta = obj.customMetadata ?? {};
      const originalName = decodeMetadataValue(meta.original_name);
      objects.push({
        key: obj.key,
        size: obj.size,
        etag: obj.etag,
        httpEtag: obj.httpEtag,
        uploaded: obj.uploaded,
        contentType: obj.httpMetadata?.contentType || detectMimeType(obj.key),
        visibility: meta.visibility === 'private' ? 'private' : 'public',
        disabled: meta.disabled === '1',
        owner: meta.owner || 'admin',
        ...(originalName ? { originalName } : {}),
      });
    }

    if (!listed.truncated) {
      break;
    }
    cursor = listed.cursor;
    if (batch === MAX_PAGE_SCAN_BATCHES - 1) {
      truncated = true;
      scanNextCursor = listed.cursor || null;
    }
  }

  // 全局按最新上传时间降序，时间相同时按键名倒序保持分页稳定
  objects.sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime() || b.key.localeCompare(a.key));

  if (objects.length <= MAX_OBJECT_LIST_CACHE_ITEMS) {
    if (objectListCache.has(effectivePrefix)) {
      objectListCache.delete(effectivePrefix);
    } else if (objectListCache.size >= MAX_OBJECT_LIST_CACHE_SCOPES) {
      const oldestKey = objectListCache.keys().next().value;
      if (oldestKey !== undefined) objectListCache.delete(oldestKey);
    }
    objectListCache.set(effectivePrefix, {
      bucket,
      epoch,
      objects,
      truncated,
      nextCursor: scanNextCursor,
      expiresAt: Date.now() + OBJECT_LIST_CACHE_TTL_MS,
    });
  } else {
    objectListCache.delete(effectivePrefix);
  }

  return { objects, truncated, nextCursor: scanNextCursor };
}

function escapeMarkdownAlt(name: string): string {
  return name.replace(/[\[\]\r\n]/g, '');
}

function normalizeListedItem(
  obj:
    | CachedListedObject
    | (Pick<R2Object, 'key' | 'size' | 'etag' | 'uploaded' | 'httpMetadata' | 'customMetadata'> & {
        httpEtag?: string;
      }),
): CachedListedObject {
  if ('visibility' in obj && 'contentType' in obj) {
    return obj;
  }
  const meta = obj.customMetadata ?? {};
  const originalName = decodeMetadataValue(meta.original_name);
  return {
    key: obj.key,
    size: obj.size,
    etag: obj.etag,
    httpEtag: obj.httpEtag,
    uploaded: obj.uploaded,
    contentType: obj.httpMetadata?.contentType || detectMimeType(obj.key),
    visibility: meta.visibility === 'private' ? 'private' : 'public',
    disabled: meta.disabled === '1',
    owner: meta.owner || 'admin',
    ...(originalName ? { originalName } : {}),
  };
}

async function toObjectItem(
  raw:
    | CachedListedObject
    | (Pick<R2Object, 'key' | 'size' | 'etag' | 'uploaded' | 'httpMetadata' | 'customMetadata'> & {
        httpEtag?: string;
      }),
  baseUrl: string,
  policy: PolicyConfig,
  signingSecret?: string,
): Promise<ObjectItem & { previewUrl: string }> {
  const obj = normalizeListedItem(raw);
  const effectiveVisibility: ObjectVisibility =
    obj.visibility === 'private' || isKeyInPrivatePrefix(obj.key, policy.privatePrefixes)
      ? 'private'
      : 'public';
  const url = buildPublicUrl(baseUrl, obj.key);
  const label = obj.originalName || obj.key.split('/').pop() || obj.key;

  let previewUrl = url;
  if (effectiveVisibility === 'private' && signingSecret) {
    const exp = Math.floor(Date.now() / 1000) + 900; // 15 分钟面板预览签名
    const sig = await signObjectPath(obj.key, exp, signingSecret);
    previewUrl = `${url}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
  }

  return {
    key: obj.key,
    group: extractGroupFromKey(obj.key),
    size: obj.size,
    etag: obj.httpEtag || obj.etag,
    contentType: obj.contentType,
    uploaded: obj.uploaded.toISOString(),
    visibility: obj.visibility,
    effectiveVisibility,
    disabled: obj.disabled,
    owner: obj.owner,
    ...(obj.originalName ? { originalName: obj.originalName } : {}),
    url,
    previewUrl,
    markdown: `![${escapeMarkdownAlt(label)}](${url})`,
  };
}

function stripEtagDecorators(tag: string): string {
  let s = tag.trim();
  if (s.startsWith('W/') || s.startsWith('w/')) {
    s = s.slice(2).trim();
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1);
  }
  return s;
}

function splitEtagList(header: string): string[] {
  const tags: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ',' && !inQuotes) {
      if (current.trim()) tags.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) tags.push(current.trim());
  return tags;
}

export function matchesIfNoneMatch(header: string | null, currentEtag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (!trimmed) return false;
  const target = stripEtagDecorators(currentEtag);
  if (!target) return false;
  for (const token of splitEtagList(trimmed)) {
    if (token === '*') return true;
    if (stripEtagDecorators(token) === target) return true;
  }
  return false;
}

function matchesIfRange(header: string | null, currentEtag: string, uploaded?: Date): boolean {
  if (!header) return true;
  const trimmed = header.trim();
  if (!trimmed) return true;
  // RFC 9110 §13.1.5: If-Range 对 ETag 要求强匹配（弱 ETag 必须回退返回完整 200）
  if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) {
    return false;
  }
  if (trimmed.startsWith('"')) {
    return !currentEtag.startsWith('W/') && trimmed === currentEtag;
  }
  if (uploaded) {
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return Math.floor(uploaded.getTime() / 1000) === Math.floor(parsed / 1000);
    }
  }
  return false;
}

async function releaseBody(body: ReadableStream<Uint8Array> | null | undefined): Promise<void> {
  if (body && typeof body.cancel === 'function') {
    try {
      await body.cancel();
    } catch {
      // 忽略流释放异常
    }
  }
}

function buildObjectResponse(
  request: Request,
  key: string,
  object: R2Object | R2ObjectBody,
  policy: PolicyConfig,
  opts: {
    isPrivateObj: boolean;
    hasValidSig: boolean;
    isAdminBypass: boolean;
    rangeSpec?: { offset: number; length: number };
    totalSizeForRange?: number;
  },
): Response {
  const etag = object.httpEtag || `"${object.etag}"`;
  const contentType = object.httpMetadata?.contentType || detectMimeType(key);
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('ETag', etag);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Accept-Ranges', 'bytes');

  let status = 200;
  if (opts.rangeSpec && opts.totalSizeForRange !== undefined) {
    status = 206;
    const end = opts.rangeSpec.offset + opts.rangeSpec.length - 1;
    headers.set('Content-Range', `bytes ${opts.rangeSpec.offset}-${end}/${opts.totalSizeForRange}`);
    headers.set('Content-Length', String(opts.rangeSpec.length));
  } else {
    headers.set('Content-Length', String(object.size));
  }

  // 防止 SVG/HTML 等非安全内联格式在同域执行脚本窃取管理页令牌
  if (!isSafeInlineMime(contentType)) {
    headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
    headers.set(
      'Content-Disposition',
      `inline; filename="${encodeURIComponent(key.split('/').pop() || 'file')}"`,
    );
  }

  if (opts.isPrivateObj || opts.hasValidSig || opts.isAdminBypass) {
    headers.set('Cache-Control', 'private, no-store');
  } else {
    headers.set('Cache-Control', `public, max-age=${policy.cacheMaxAge}`);
  }

  const body = request.method === 'HEAD' ? null : (object as R2ObjectBody).body;
  return new Response(body, { status, headers });
}

async function putEdgeCache(
  cache: Cache,
  cacheRequest: Request,
  response: Response,
  ctx?: ExecutionContext,
): Promise<void> {
  const putPromise = cache.put(cacheRequest, response.clone()).catch(() => {});
  if (ctx) {
    ctx.waitUntil(putPromise);
  } else {
    await putPromise;
  }
}

/** 包装 Edge Cache HIT 响应：保留 Age 等原头，同时按当前策略刷新 Cache-Control max-age */
function applyEdgeCacheResponse(hit: Response, cacheMaxAge: number): Response {
  const headers = new Headers(hit.headers);
  headers.set('Cache-Control', `public, max-age=${cacheMaxAge}`);
  return new Response(hit.body, {
    status: hit.status,
    statusText: hit.statusText,
    headers,
  });
}

async function purgeKeyCaches(request: Request, policy: PolicyConfig, key: string): Promise<void> {
  const reqOrigin = new URL(request.url).origin;
  await purgeEdgeCache(reqOrigin, key);
  if (policy.publicBaseUrl && !policy.publicBaseUrl.startsWith(reqOrigin)) {
    await purgeEdgeCache(policy.publicBaseUrl, key);
  }
}

export async function handleServeObject(
  request: Request,
  env: WorkerEnv,
  ctx: ExecutionContext | undefined,
  rawKey: string,
  policy: PolicyConfig,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  let key: string;
  try {
    key = normalizeObjectKey(rawKey);
  } catch {
    return new Response('Not Found', { status: 404 });
  }

  const url = new URL(request.url);
  const expParam = url.searchParams.get('exp');
  const sigParam = url.searchParams.get('sig');
  let hasValidSig = false;
  if (expParam && sigParam) {
    const signingSecret = await resolveSigningSecret(env);
    if (signingSecret) {
      hasValidSig = await verifyObjectSignature(key, expParam, sigParam, signingSecret);
    }
  }

  // 如果全局公网访问关闭，仅允许签名外链或已认证管理员直读
  let isAdminBypass = false;
  if (!policy.publicAccess && !hasValidSig) {
    const auth = await authenticateRequest(request, env, policy);
    if (auth.ok && auth.actor.role === 'admin') {
      isAdminBypass = true;
    } else {
      return new Response('Public access is disabled', {
        status: 403,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
  }

  // 防盗链 Referer 校验（签名外链和管理员直读豁免）
  if (!hasValidSig && !isAdminBypass) {
    const referer = request.headers.get('Referer');
    if (!matchesReferer(referer, policy.allowedReferers, policy.allowEmptyReferer, url.hostname)) {
      return new Response('Forbidden: Referer not allowed', {
        status: 403,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
  }

  const inPrivatePrefix = isKeyInPrivatePrefix(key, policy.privatePrefixes);
  if (inPrivatePrefix && !hasValidSig && !isAdminBypass) {
    return new Response('Forbidden: Signed URL required', {
      status: 403,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const rangeHeader = request.headers.get('Range');
  const hasRange = Boolean(rangeHeader && /^bytes=/i.test(rangeHeader.trim()));
  const ifNoneMatch = request.headers.get('If-None-Match');
  const ifRange = request.headers.get('If-Range');

  const cache = getDefaultCache();
  const eligibleForEdgeCache =
    cache !== null &&
    request.method === 'GET' &&
    !hasRange &&
    !hasValidSig &&
    !isAdminBypass &&
    !inPrivatePrefix &&
    policy.publicAccess &&
    policy.cacheMaxAge > 0;
  const cacheRequest = eligibleForEdgeCache
    ? new Request(`${url.origin}/${encodePathSegments(key)}`, { method: 'GET' })
    : null;

  // 路径 1：可走 Edge Cache 且无 If-None-Match 的公开 GET
  // 先查边缘缓存：MISS 时直接单次 R2 GET（避免 HEAD→GET 双读）；HIT 时以 R2 HEAD 强一致校验后返回缓存体
  if (eligibleForEdgeCache && !ifNoneMatch && cache && cacheRequest) {
    let hit: Response | undefined;
    try {
      hit = await cache.match(cacheRequest);
    } catch {
      hit = undefined;
    }

    if (hit) {
      const headObj = await env.BUCKET.head(key);
      if (!headObj) {
        await releaseBody(hit.body);
        return new Response('Not Found', { status: 404 });
      }
      const headMeta = headObj.customMetadata ?? {};
      if (headMeta.disabled === '1') {
        await releaseBody(hit.body);
        return new Response('Forbidden: Object is disabled', {
          status: 403,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      if (headMeta.visibility === 'private') {
        await releaseBody(hit.body);
        return new Response('Forbidden: Signed URL required', {
          status: 403,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      const headEtag = headObj.httpEtag || `"${headObj.etag}"`;
      if (hit.headers.get('ETag') === headEtag) {
        return applyEdgeCacheResponse(hit, policy.cacheMaxAge);
      }
      await releaseBody(hit.body);
    }

    // Cache MISS 或 ETag 已变化：单次 R2 GET 取元数据与正文流并写回边缘缓存
    const object = await env.BUCKET.get(key);
    if (!object) {
      return new Response('Not Found', { status: 404 });
    }
    const meta = object.customMetadata ?? {};
    if (meta.disabled === '1') {
      await releaseBody(object.body);
      return new Response('Forbidden: Object is disabled', {
        status: 403,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    if (meta.visibility === 'private') {
      await releaseBody(object.body);
      return new Response('Forbidden: Signed URL required', {
        status: 403,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    const response = buildObjectResponse(request, key, object, policy, {
      isPrivateObj: false,
      hasValidSig: false,
      isAdminBypass: false,
    });
    await putEdgeCache(cache, cacheRequest, response, ctx);
    return response;
  }

  // 路径 2：不走 Edge Cache 且无 Range、无 If-None-Match 的普通 GET（签名私有文件、管理员直读、cacheMaxAge=0、无 Cache API）
  // 直接单次 R2 GET 合并元数据校验与正文流，省去 1 次 HEAD 与 RTT 且无 HEAD→GET 版本差
  if (!eligibleForEdgeCache && request.method === 'GET' && !hasRange && !ifNoneMatch) {
    const object = await env.BUCKET.get(key);
    if (!object) {
      return new Response('Not Found', { status: 404 });
    }
    const meta = object.customMetadata ?? {};
    if (meta.disabled === '1' && !isAdminBypass) {
      await releaseBody(object.body);
      return new Response('Forbidden: Object is disabled', {
        status: 403,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    const isPrivateObj = inPrivatePrefix || meta.visibility === 'private';
    if (isPrivateObj && !hasValidSig && !isAdminBypass) {
      await releaseBody(object.body);
      return new Response('Forbidden: Signed URL required', {
        status: 403,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    return buildObjectResponse(request, key, object, policy, {
      isPrivateObj,
      hasValidSig,
      isAdminBypass,
    });
  }

  // 路径 3：HEAD / Range / 带 If-None-Match 的条件请求，先走强一致 R2 HEAD
  const headObj = await env.BUCKET.head(key);
  if (!headObj) {
    return new Response('Not Found', { status: 404 });
  }

  const headMeta = headObj.customMetadata ?? {};
  if (headMeta.disabled === '1' && !isAdminBypass) {
    return new Response('Forbidden: Object is disabled', {
      status: 403,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const isPrivateObj = inPrivatePrefix || headMeta.visibility === 'private';
  if (isPrivateObj && !hasValidSig && !isAdminBypass) {
    return new Response('Forbidden: Signed URL required', {
      status: 403,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const headEtag = headObj.httpEtag || `"${headObj.etag}"`;
  const noStoreCacheControl = isPrivateObj || hasValidSig || isAdminBypass;
  // RFC 9110 §13.2.2 / §14.2: If-None-Match 优先于 Range 评估，匹配时直接返回 304
  if (matchesIfNoneMatch(ifNoneMatch, headEtag)) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: headEtag,
        'Cache-Control': noStoreCacheControl
          ? 'private, no-store'
          : `public, max-age=${policy.cacheMaxAge}`,
      },
    });
  }

  if (request.method === 'HEAD') {
    return buildObjectResponse(request, key, headObj, policy, {
      isPrivateObj,
      hasValidSig,
      isAdminBypass,
    });
  }

  // 若是可走 Edge Cache 的公开 GET（带 If-None-Match 但未命中 304），仍尝试命中边缘缓存
  if (eligibleForEdgeCache && cache && cacheRequest && !isPrivateObj && headMeta.disabled !== '1') {
    try {
      const hit = await cache.match(cacheRequest);
      if (hit) {
        if (hit.headers.get('ETag') === headEtag) {
          return applyEdgeCacheResponse(hit, policy.cacheMaxAge);
        }
        await releaseBody(hit.body);
      }
    } catch {
      // 忽略边缘缓存不可用异常
    }
  }

  let rangeSpec: { offset: number; length: number } | undefined;
  let totalSizeForRange: number | undefined;
  const applyRange = hasRange && matchesIfRange(ifRange, headEtag, headObj.uploaded);
  if (applyRange && rangeHeader) {
    totalSizeForRange = headObj.size;
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!match || (!match[1] && !match[2])) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${headObj.size}` },
      });
    }
    let start: number;
    let end: number;
    if (match[1] === '') {
      const suffixLen = Number(match[2]);
      if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: { 'Content-Range': `bytes */${headObj.size}` },
        });
      }
      start = Math.max(0, headObj.size - suffixLen);
      end = headObj.size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? headObj.size - 1 : Math.min(headObj.size - 1, Number(match[2]));
    }
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      start >= headObj.size ||
      end < start
    ) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${headObj.size}` },
      });
    }
    rangeSpec = { offset: start, length: end - start + 1 };
  }

  let activeRangeSpec = rangeSpec;
  let activeTotalSize = totalSizeForRange;
  let object: R2Object | R2ObjectBody | null;
  if (activeRangeSpec) {
    object = await env.BUCKET.get(key, {
      range: activeRangeSpec,
      onlyIf: { etagMatches: headObj.etag },
    });
    if (!object) {
      return new Response('Not Found', { status: 404 });
    }
    // HEAD→GET 期间若对象已被同名覆盖（R2 条件读取返回无 body 的 R2Object），
    // 回退读取最新完整对象并按最新元数据校验权限，避免跨版本拼接（If-Range 版本变化同样回退 200）
    if (!('body' in object) || !object.body) {
      activeRangeSpec = undefined;
      activeTotalSize = undefined;
      object = await env.BUCKET.get(key);
      if (!object) {
        return new Response('Not Found', { status: 404 });
      }
    }
  } else {
    object = await env.BUCKET.get(key);
    if (!object) {
      return new Response('Not Found', { status: 404 });
    }
  }

  const meta = object.customMetadata ?? {};
  if (meta.disabled === '1' && !isAdminBypass) {
    await releaseBody((object as R2ObjectBody).body);
    return new Response('Forbidden: Object is disabled', {
      status: 403,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  const finalIsPrivate = inPrivatePrefix || meta.visibility === 'private';
  if (finalIsPrivate && !hasValidSig && !isAdminBypass) {
    await releaseBody((object as R2ObjectBody).body);
    return new Response('Forbidden: Signed URL required', {
      status: 403,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const response = buildObjectResponse(request, key, object, policy, {
    isPrivateObj: finalIsPrivate,
    hasValidSig,
    isAdminBypass,
    rangeSpec: activeRangeSpec,
    totalSizeForRange: activeTotalSize,
  });

  if (
    eligibleForEdgeCache &&
    cache &&
    cacheRequest &&
    response.status === 200 &&
    !finalIsPrivate &&
    meta.disabled !== '1'
  ) {
    await putEdgeCache(cache, cacheRequest, response, ctx);
  }

  return response;
}

export async function handleUpload(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
): Promise<Response> {
  const url = new URL(request.url);
  const reqContentType = request.headers.get('Content-Type') || '';

  let fileData: ArrayBuffer | ReadableStream<Uint8Array>;
  let incomingBytes = 0;
  const rawHeaderFilename = request.headers.get('X-Filename') || '';
  let filename = url.searchParams.get('filename') || '';
  if (!filename && rawHeaderFilename) {
    try {
      filename = decodeURIComponent(rawHeaderFilename);
    } catch {
      filename = rawHeaderFilename;
    }
  }
  let contentType = '';
  let explicitKey = url.searchParams.get('key') || '';
  let group = url.searchParams.get('group') || '';
  let prefix = url.searchParams.get('prefix') || '';
  let flat = url.searchParams.get('flat') === '1' || url.searchParams.get('flat') === 'true';
  let visibility: ObjectVisibility =
    url.searchParams.get('visibility') === 'private' ? 'private' : 'public';
  let shorten = url.searchParams.get('shorten') === '1' || url.searchParams.get('shorten') === 'true';
  let shortSlug = url.searchParams.get('slug') || '';

  if (reqContentType.toLowerCase().includes('multipart/form-data')) {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return errorResponse(request, 400, 'Invalid multipart/form-data payload');
    }
    const fileField = form.get('file');
    if (!(fileField instanceof File)) {
      return errorResponse(request, 400, 'Missing "file" field in multipart form');
    }
    if (fileField.size === 0) {
      return errorResponse(request, 400, 'Upload file cannot be empty');
    }
    if (fileField.size > MAX_UPLOAD_BYTES) {
      return errorResponse(
        request,
        413,
        `File exceeds Worker upload limit (${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)} MiB). Use CLI direct R2 mode for larger files.`,
      );
    }
    incomingBytes = fileField.size;
    fileData = fileField.stream();
    filename = String(form.get('filename') || fileField.name || filename || 'upload.bin');
    contentType = fileField.type || detectMimeType(filename);
    explicitKey = String(form.get('key') || explicitKey || '').trim();
    group = String(form.get('group') || group || '').trim();
    prefix = String(form.get('prefix') || prefix || '').trim();
    if (form.get('flat') === '1' || form.get('flat') === 'true') flat = true;
    if (form.get('visibility') === 'private') visibility = 'private';
    if (form.get('shorten') === '1' || form.get('shorten') === 'true') shorten = true;
    shortSlug = String(form.get('slug') || shortSlug || '').trim();
  } else {
    const contentLengthHeader = request.headers.get('Content-Length');
    const contentLength = contentLengthHeader !== null ? Number(contentLengthHeader) : NaN;
    if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES) {
      return errorResponse(
        request,
        413,
        `Payload exceeds Worker upload limit (${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)} MiB).`,
      );
    }
    if (Number.isFinite(contentLength) && contentLength <= 0) {
      return errorResponse(request, 400, 'Upload body cannot be empty');
    }
    // 已知长度的原始二进制流直接零拷贝透传给 R2，支持大 MP4 录屏且几乎不占 Worker 内存
    if (request.body && Number.isFinite(contentLength) && contentLength > 0) {
      incomingBytes = contentLength;
      fileData = request.body;
    } else {
      const buf = await request.arrayBuffer();
      if (buf.byteLength > MAX_UPLOAD_BYTES) {
        return errorResponse(
          request,
          413,
          `Payload exceeds Worker upload limit (${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)} MiB).`,
        );
      }
      if (buf.byteLength === 0) {
        return errorResponse(request, 400, 'Upload body cannot be empty');
      }
      incomingBytes = buf.byteLength;
      fileData = buf;
    }
    contentType =
      reqContentType && !reqContentType.includes('application/octet-stream')
        ? reqContentType.split(';')[0]!.trim()
        : detectMimeType(explicitKey || filename || 'file.bin');
    if (!filename) {
      filename = explicitKey.split('/').pop() || 'upload';
    }
  }

  let key: string;
  try {
    if (explicitKey) {
      key = normalizeObjectKey(explicitKey);
      if (actor.role !== 'admin' && actor.allowedPrefix && !key.startsWith(actor.allowedPrefix)) {
        if (key.startsWith('u/')) {
          return errorResponse(
            request,
            403,
            `Access denied: token is restricted to prefix "${actor.allowedPrefix}"`,
          );
        }
        key = normalizeObjectKey(`${actor.allowedPrefix}${key}`);
      }
    } else {
      let effectivePrefix = prefix ? normalizePrefix(prefix) : '';
      let effectiveGroup = group || (actor.role === 'admin' ? policy.defaultGroup : '');
      if (actor.role !== 'admin' && actor.allowedPrefix) {
        if (effectivePrefix && !effectivePrefix.startsWith(actor.allowedPrefix)) {
          if (effectivePrefix.startsWith('u/')) {
            return errorResponse(
              request,
              403,
              `Access denied: token is restricted to prefix "${actor.allowedPrefix}"`,
            );
          }
          effectivePrefix = normalizePrefix(`${actor.allowedPrefix}${effectivePrefix}`);
        } else if (!effectivePrefix) {
          if (effectiveGroup && effectiveGroup !== 'default') {
            const normGrp = normalizePrefix(effectiveGroup);
            if (normGrp.startsWith(actor.allowedPrefix)) {
              effectivePrefix = normGrp;
            } else if (normGrp.startsWith('u/')) {
              return errorResponse(
                request,
                403,
                `Access denied: token is restricted to prefix "${actor.allowedPrefix}"`,
              );
            } else {
              effectivePrefix = normalizePrefix(`${actor.allowedPrefix}${normGrp}`);
            }
          } else {
            effectivePrefix = actor.allowedPrefix;
          }
        }
        effectiveGroup = '';
      }
      key = generateObjectKey({
        filename,
        contentType,
        group: effectiveGroup,
        prefix: effectivePrefix,
        flat,
      });
    }
  } catch (err) {
    return errorResponse(request, 400, (err as Error).message);
  }

  if (!isKeyAllowedForActor(actor, key)) {
    return errorResponse(
      request,
      403,
      `Access denied: token is restricted to prefix "${actor.allowedPrefix}"`,
    );
  }

  // 协作者轻量软空间配额（独立只扫该协作者目录，不读短链；无覆盖上传时超额早停，覆盖上传按体积差额计算）
  if (actor.role === 'member' && actor.quotaMb && actor.quotaMb > 0 && actor.allowedPrefix) {
    const quotaBytes = actor.quotaMb * 1024 * 1024;
    let usedBytes: number;
    let deltaBytes: number;
    if (explicitKey) {
      const [bytesUsed, existingObj] = await Promise.all([
        computePrefixBytes(env.BUCKET, actor.allowedPrefix),
        env.BUCKET.head(key),
      ]);
      usedBytes = bytesUsed;
      deltaBytes = Math.max(0, incomingBytes - (existingObj?.size ?? 0));
    } else {
      deltaBytes = incomingBytes;
      usedBytes = await computePrefixBytes(
        env.BUCKET,
        actor.allowedPrefix,
        quotaBytes - incomingBytes,
      );
    }
    if (usedBytes + deltaBytes > quotaBytes) {
      return errorResponse(
        request,
        413,
        `已超出个人空间软限额 (${actor.quotaMb} MB)，请清理旧文件或联系管理员调整配额`,
        'quota_exceeded',
      );
    }
  }

  const uploadedAt = new Date().toISOString();
  const customMetadata: Record<string, string> = {
    visibility,
    disabled: '0',
    owner: actor.name,
    uploaded_at: uploadedAt,
  };
  if (filename) {
    customMetadata.original_name = encodeMetadataValue(filename.slice(0, 180));
  }

  const putResult = await env.BUCKET.put(key, fileData, {
    httpMetadata: {
      contentType: contentType || detectMimeType(key),
    },
    customMetadata,
  });

  await purgeKeyCaches(request, policy, key);
  invalidateMediaCache();

  const baseUrl = resolvePublicBaseUrl(request, env, policy);
  const needsSigning =
    visibility === 'private' || isKeyInPrivatePrefix(key, policy.privatePrefixes);
  const signingSecret = needsSigning ? await resolveSigningSecret(env) : undefined;
  const item = await toObjectItem(putResult, baseUrl, policy, signingSecret);

  let shortUrl: string | undefined;
  let linkSlug: string | undefined;
  const canCreateShort = actor.role === 'admin' || (actor.maxLinks ?? policy.memberMaxLinks) !== 0;
  if (shorten && canCreateShort) {
    try {
      const link = await createShortLinkInternal(env.BUCKET, actor, policy, {
        target: key,
        targetType: 'image',
        slug: shortSlug || undefined,
        mode: 'proxy',
        note: filename || key,
      });
      linkSlug = link.slug;
      shortUrl = buildShortUrl(baseUrl, link.slug, policy.shortLinkPrefix);
    } catch {
      // 短链创建失败（如达到软上限）不阻塞已成功上传的图片
    }
  }

  return jsonResponse(
    request,
    {
      ok: true,
      object: item,
      ...(shortUrl ? { shortUrl, slug: linkSlug } : {}),
    },
    201,
  );
}

export async function handleListObjects(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
): Promise<Response> {
  const url = new URL(request.url);
  const rawPrefix = url.searchParams.get('prefix') || '';
  const group = (url.searchParams.get('group') || '').trim();
  const query = (url.searchParams.get('q') || '').trim().toLowerCase();
  const cursorParam = url.searchParams.get('cursor') || undefined;
  const limitRaw = Number(url.searchParams.get('limit') || 60);
  const limit = Math.max(1, Math.min(200, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 60));

  let requestedPrefix = '';
  try {
    if (rawPrefix) {
      requestedPrefix = normalizePrefix(rawPrefix);
    } else if (group && group !== 'all' && group !== 'default') {
      requestedPrefix = normalizePrefix(group);
    }
  } catch (err) {
    return errorResponse(request, 400, (err as Error).message);
  }

  const effectivePrefix = constrainPrefixForActor(actor, requestedPrefix);
  if (effectivePrefix === null) {
    return errorResponse(
      request,
      403,
      `Access denied: token is restricted to prefix "${actor.allowedPrefix}"`,
    );
  }

  const baseUrl = resolvePublicBaseUrl(request, env, policy);

  // 页码分页模式：传入 page 时优先启用（全局按上传时间降序、精确总数与随机翻页）；
  // 若当前前缀超过单次扫描上限（20,000 对象），truncated=true 且返回 nextCursor 供游标续读后续对象。
  if (url.searchParams.has('page')) {
    const rawPage = Number(url.searchParams.get('page'));
    const requestedPage = Math.max(1, Number.isFinite(rawPage) ? Math.floor(rawPage) : 1);
    const forceFresh = url.searchParams.get('fresh') === '1';

    const { objects, truncated, nextCursor: scanNextCursor } = await listAllObjectsForPrefix(
      env.BUCKET,
      effectivePrefix,
      forceFresh,
    );

    const needsFilter = Boolean(query) || (actor.role === 'admin' && group === 'default');
    const filtered = needsFilter
      ? objects.filter((obj) => {
          if (actor.role === 'admin' && group === 'default' && obj.key.includes('/')) return false;
          if (query) {
            const hay = `${obj.key} ${obj.originalName || ''} ${obj.owner}`.toLowerCase();
            if (!hay.includes(query)) return false;
          }
          return true;
        })
      : objects;

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(requestedPage, totalPages);
    const start = (page - 1) * limit;
    const pageSlice = filtered.slice(start, start + limit);

    const needsSigning = pageSlice.some(
      (obj) =>
        obj.visibility === 'private' || isKeyInPrivatePrefix(obj.key, policy.privatePrefixes),
    );
    const signingSecret = needsSigning ? await resolveSigningSecret(env) : undefined;

    const items = await Promise.all(
      pageSlice.map((obj) => toObjectItem(obj, baseUrl, policy, signingSecret)),
    );

    const wantSummary =
      url.searchParams.get('summary') === '1' &&
      !group &&
      !rawPrefix &&
      !query &&
      !truncated;
    const summary = wantSummary
      ? summarizeListedObjects(objects, policy, actor, truncated)
      : undefined;

    return jsonResponse(request, {
      ok: true,
      items,
      page,
      limit,
      total,
      totalPages,
      hasPrev: page > 1,
      hasNext: page < totalPages,
      truncated,
      nextCursor: truncated ? scanNextCursor : null,
      count: items.length,
      ...(summary ? { summary } : {}),
    });
  }

  const collected: R2Object[] = [];
  let cursor = cursorParam;
  let nextCursor: string | null = null;
  let safetyLoops = 0;

  while (collected.length < limit && safetyLoops < 20) {
    safetyLoops++;
    const remaining = limit - collected.length;
    const listed = await env.BUCKET.list({
      prefix: effectivePrefix || undefined,
      limit: remaining,
      cursor,
      include: ['httpMetadata', 'customMetadata'],
    } as R2ListOptions);

    for (const obj of listed.objects) {
      if (obj.key.startsWith(INTERNAL_PREFIX)) continue;
      if (actor.role === 'admin' && group === 'default' && obj.key.includes('/')) continue;
      if (query) {
        const orig = decodeMetadataValue(obj.customMetadata?.original_name) || '';
        const hay = `${obj.key} ${orig} ${obj.customMetadata?.owner || ''}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }
      collected.push(obj);
    }

    if (!listed.truncated) {
      nextCursor = null;
      break;
    }
    cursor = listed.cursor;
    nextCursor = listed.cursor;
    if (collected.length >= limit) break;
  }

  // 列表按最新上传靠前，符合图床预览直觉
  collected.sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime());

  const needsSigning = collected.some(
    (obj) =>
      obj.customMetadata?.visibility === 'private' ||
      isKeyInPrivatePrefix(obj.key, policy.privatePrefixes),
  );
  const signingSecret = needsSigning ? await resolveSigningSecret(env) : undefined;

  const items = await Promise.all(
    collected.map((obj) => toObjectItem(obj, baseUrl, policy, signingSecret)),
  );

  return jsonResponse(request, {
    ok: true,
    items,
    nextCursor,
    count: items.length,
  });
}

export async function handleGetObjectMeta(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
  rawKey: string,
): Promise<Response> {
  let key: string;
  try {
    key = normalizeObjectKey(rawKey);
  } catch (err) {
    return errorResponse(request, 400, (err as Error).message);
  }

  if (!isKeyAllowedForActor(actor, key)) {
    return errorResponse(request, 403, 'Access denied for this object prefix');
  }

  const obj = await env.BUCKET.head(key);
  if (!obj) {
    return errorResponse(request, 404, 'Object not found');
  }

  const baseUrl = resolvePublicBaseUrl(request, env, policy);
  const needsSigning =
    obj.customMetadata?.visibility === 'private' ||
    isKeyInPrivatePrefix(key, policy.privatePrefixes);
  const signingSecret = needsSigning ? await resolveSigningSecret(env) : undefined;
  const item = await toObjectItem(obj, baseUrl, policy, signingSecret);

  return jsonResponse(request, { ok: true, object: item });
}

export async function handlePatchObject(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
  rawKey: string,
): Promise<Response> {
  let key: string;
  try {
    key = normalizeObjectKey(rawKey);
  } catch (err) {
    return errorResponse(request, 400, (err as Error).message);
  }

  if (!isKeyAllowedForActor(actor, key)) {
    return errorResponse(request, 403, 'Access denied for this object prefix');
  }

  let body: {
    visibility?: ObjectVisibility;
    disabled?: boolean;
    moveToKey?: string;
    moveToGroup?: string;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return errorResponse(request, 400, 'Invalid JSON body');
  }

  const headObj = await env.BUCKET.head(key);
  if (!headObj) {
    return errorResponse(request, 404, 'Object not found');
  }

  const currentMeta = headObj.customMetadata ?? {};
  const currentVisibility: ObjectVisibility =
    currentMeta.visibility === 'private' ? 'private' : 'public';
  const currentDisabled = currentMeta.disabled === '1';

  const nextVisibility: ObjectVisibility =
    body.visibility === 'public' || body.visibility === 'private'
      ? body.visibility
      : currentVisibility;
  const nextDisabled = typeof body.disabled === 'boolean' ? body.disabled : currentDisabled;

  let targetKey = key;
  try {
    if (body.moveToKey) {
      targetKey = normalizeObjectKey(body.moveToKey);
      if (actor.role !== 'admin' && actor.allowedPrefix && !targetKey.startsWith(actor.allowedPrefix) && !targetKey.startsWith('u/')) {
        targetKey = normalizeObjectKey(`${actor.allowedPrefix}${targetKey}`);
      }
    } else if (typeof body.moveToGroup === 'string') {
      const trimmedGrp = body.moveToGroup.trim();
      if (actor.role !== 'admin' && actor.allowedPrefix) {
        const basename = key.split('/').pop()!;
        if (!trimmedGrp || trimmedGrp === 'default') {
          targetKey = normalizeObjectKey(`${actor.allowedPrefix}${basename}`);
        } else if (trimmedGrp.startsWith('u/')) {
          targetKey = computeMovedKeyForGroup(key, trimmedGrp);
        } else {
          targetKey = normalizeObjectKey(`${actor.allowedPrefix}${normalizePrefix(trimmedGrp)}${basename}`);
        }
      } else {
        targetKey = computeMovedKeyForGroup(key, trimmedGrp);
      }
    }
  } catch (err) {
    return errorResponse(request, 400, (err as Error).message);
  }

  if (!isKeyAllowedForActor(actor, targetKey)) {
    return errorResponse(request, 403, 'Target path is outside allowed prefix');
  }

  const baseUrl = resolvePublicBaseUrl(request, env, policy);

  // 无任何实际变更时直接返回现有元数据，跳过整文件读取、重写与缓存失效
  if (
    targetKey === key &&
    nextVisibility === currentVisibility &&
    nextDisabled === currentDisabled
  ) {
    const needsSigning =
      nextVisibility === 'private' || isKeyInPrivatePrefix(key, policy.privatePrefixes);
    const signingSecret = needsSigning ? await resolveSigningSecret(env) : undefined;
    const item = await toObjectItem(headObj, baseUrl, policy, signingSecret);
    return jsonResponse(request, {
      ok: true,
      object: item,
    });
  }

  const existing = await env.BUCKET.get(key);
  if (!existing) {
    return errorResponse(request, 404, 'Object not found');
  }

  const nextMeta: Record<string, string> = { ...(existing.customMetadata ?? {}) };
  if (body.visibility === 'public' || body.visibility === 'private') {
    nextMeta.visibility = body.visibility;
  }
  if (typeof body.disabled === 'boolean') {
    nextMeta.disabled = body.disabled ? '1' : '0';
  }

  const written = await env.BUCKET.put(targetKey, existing.body, {
    httpMetadata: existing.httpMetadata,
    customMetadata: nextMeta,
  });

  if (targetKey !== key) {
    await env.BUCKET.delete(key);
    await purgeKeyCaches(request, policy, key);
  }
  await purgeKeyCaches(request, policy, targetKey);
  invalidateMediaCache();

  const needsSigning =
    nextVisibility === 'private' || isKeyInPrivatePrefix(targetKey, policy.privatePrefixes);
  const signingSecret = needsSigning ? await resolveSigningSecret(env) : undefined;
  const item = await toObjectItem(written, baseUrl, policy, signingSecret);

  return jsonResponse(request, {
    ok: true,
    object: item,
    movedFrom: targetKey !== key ? key : undefined,
  });
}

export async function handleDeleteObject(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
  rawKey: string,
): Promise<Response> {
  let key: string;
  try {
    key = normalizeObjectKey(rawKey);
  } catch (err) {
    return errorResponse(request, 400, (err as Error).message);
  }

  if (!isKeyAllowedForActor(actor, key)) {
    return errorResponse(request, 403, 'Access denied for this object prefix');
  }

  await env.BUCKET.delete(key);
  await purgeKeyCaches(request, policy, key);
  invalidateMediaCache();

  return jsonResponse(request, { ok: true, deleted: key });
}

export async function handleBatchDelete(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
): Promise<Response> {
  let body: { keys?: unknown };
  try {
    body = (await request.json()) as { keys?: unknown };
  } catch {
    return errorResponse(request, 400, 'Invalid JSON body');
  }
  if (!Array.isArray(body.keys) || body.keys.length === 0) {
    return errorResponse(request, 400, 'Expected non-empty "keys" array');
  }
  if (body.keys.length > 200) {
    return errorResponse(request, 400, 'Batch delete supports at most 200 keys per call');
  }

  const validKeys: string[] = [];
  for (const raw of body.keys) {
    if (typeof raw !== 'string') continue;
    try {
      const normalized = normalizeObjectKey(raw);
      if (!isKeyAllowedForActor(actor, normalized)) {
        return errorResponse(request, 403, `Access denied for key "${normalized}"`);
      }
      validKeys.push(normalized);
    } catch (err) {
      return errorResponse(request, 400, (err as Error).message);
    }
  }

  if (validKeys.length > 0) {
    await env.BUCKET.delete(validKeys);
    // 仅小批量删除尽力主动驱逐边缘缓存，大批量避免触发 Cache API 子请求风暴（读取端会强一致校验 R2 HEAD）
    if (validKeys.length <= 10) {
      await Promise.all(validKeys.map((k) => purgeKeyCaches(request, policy, k)));
    }
    invalidateMediaCache();
  }

  return jsonResponse(request, {
    ok: true,
    deleted: validKeys,
    count: validKeys.length,
  });
}

export async function handleSignObject(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
): Promise<Response> {
  const secret = await resolveSigningSecret(env);
  if (!secret) {
    return errorResponse(request, 503, 'Signing secret is not configured');
  }

  let body: { key?: string; ttl?: string | number };
  try {
    body = (await request.json()) as { key?: string; ttl?: string | number };
  } catch {
    return errorResponse(request, 400, 'Invalid JSON body');
  }

  let key: string;
  let ttlSec: number;
  try {
    key = normalizeObjectKey(body.key || '');
    ttlSec = parseDurationSeconds(body.ttl ?? '1h');
  } catch (err) {
    return errorResponse(request, 400, (err as Error).message);
  }

  if (!isKeyAllowedForActor(actor, key)) {
    return errorResponse(request, 403, 'Access denied for this object prefix');
  }

  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = await signObjectPath(key, exp, secret);
  const baseUrl = resolvePublicBaseUrl(request, env, policy);
  const signedUrl = `${buildPublicUrl(baseUrl, key)}?exp=${exp}&sig=${encodeURIComponent(sig)}`;

  return jsonResponse(request, {
    ok: true,
    key,
    url: signedUrl,
    expiresAt: new Date(exp * 1000).toISOString(),
    ttlSeconds: ttlSec,
  });
}
