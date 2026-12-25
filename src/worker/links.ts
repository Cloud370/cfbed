import { LINKS_PREFIX } from '../shared/constants.js';
import { parseDurationSeconds } from '../shared/signing.js';
import type {
  AuthActor,
  PolicyConfig,
  ShortLinkMode,
  ShortLinkRecord,
  ShortLinkTargetType,
} from '../shared/types.js';
import {
  buildPublicUrl,
  buildShortUrl,
  generateShortSlug,
  normalizeSlug,
  validateShortLinkTarget,
} from '../shared/validation.js';
import { isKeyAllowedForActor } from './auth.js';
import { errorResponse, jsonResponse, resolvePublicBaseUrl, type WorkerEnv } from './env.js';
import { handleServeObject } from './objects.js';
import { loadPolicy } from './policy.js';
import { invalidateStatsCache } from './stats.js';

export function shortLinkStorageKey(slug: string): string {
  return `${LINKS_PREFIX}${slug}.json`;
}

export async function getShortLinkRecord(
  bucket: R2Bucket,
  slug: string,
): Promise<ShortLinkRecord | null> {
  const obj = await bucket.get(shortLinkStorageKey(slug));
  if (!obj) return null;
  try {
    return (await obj.json()) as ShortLinkRecord;
  } catch {
    return null;
  }
}

function actorOwnerId(actor: AuthActor): string {
  return actor.role === 'admin' ? 'admin' : actor.memberId || actor.name;
}

function isLinkOwnedByActor(record: ShortLinkRecord, actor: AuthActor): boolean {
  if (actor.role === 'admin') return true;
  if (record.ownerId) {
    return record.ownerId === actorOwnerId(actor);
  }
  return record.owner === actor.name;
}

/**
 * O(1) 翻页级统计协作者名下短链条数：优先直接从 R2 list 的 customMetadata 读取 owner_id，
 * 避免对全站上千条短链逐一 GET 触发 Workers 子请求上限；传入 stopAt 时达到上限即早停。
 */
export async function countLinksByActor(
  bucket: R2Bucket,
  actor: AuthActor,
  stopAt?: number,
): Promise<number> {
  const hasStop = typeof stopAt === 'number' && Number.isFinite(stopAt) && stopAt > 0;
  const targetOwnerId = actorOwnerId(actor);
  let count = 0;
  let cursor: string | undefined;
  for (let i = 0; i < 5; i++) {
    const listed = await bucket.list({
      prefix: LINKS_PREFIX,
      limit: 1000,
      cursor,
      include: ['customMetadata'],
    } as R2ListOptions);
    const missingMetaKeys: string[] = [];
    for (const o of listed.objects) {
      if (!o.key.endsWith('.json')) continue;
      const meta = o.customMetadata;
      if (meta?.owner_id) {
        if (meta.owner_id === targetOwnerId) {
          count++;
          if (hasStop && count >= stopAt) return count;
        }
      } else if (meta?.owner) {
        if (meta.owner === actor.name) {
          count++;
          if (hasStop && count >= stopAt) return count;
        }
      } else {
        missingMetaKeys.push(o.key);
      }
    }
    if (missingMetaKeys.length > 0) {
      const fallback = await Promise.all(
        missingMetaKeys.slice(0, 40).map(async (k) => {
          const obj = await bucket.get(k);
          if (!obj) return null;
          try {
            return (await obj.json()) as ShortLinkRecord;
          } catch {
            return null;
          }
        }),
      );
      for (const rec of fallback) {
        if (rec && isLinkOwnedByActor(rec, actor)) {
          count++;
          if (hasStop && count >= stopAt) return count;
        }
      }
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return count;
}

export interface CreateLinkInput {
  target: string;
  targetType?: ShortLinkTargetType;
  slug?: string;
  mode?: ShortLinkMode;
  statusCode?: 301 | 302 | 307 | 308;
  ttl?: string | number;
  expiresAt?: string;
  note?: string;
}

class ShortLinkError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function createShortLinkInternal(
  bucket: R2Bucket,
  actor: AuthActor,
  policy: PolicyConfig,
  input: CreateLinkInput,
): Promise<ShortLinkRecord> {
  if (actor.role === 'member') {
    const maxLinks = actor.maxLinks ?? policy.memberMaxLinks;
    if (maxLinks === 0) {
      throw new ShortLinkError('管理员已关闭协作者短链功能', 403, 'links_disabled');
    }
    if (maxLinks > 0) {
      const currentCount = await countLinksByActor(bucket, actor, maxLinks);
      if (currentCount >= maxLinks) {
        throw new ShortLinkError(
          `已达到个人短链软上限 (${maxLinks} 条)，请先删除旧短链后再创建`,
          429,
          'link_quota_exceeded',
        );
      }
    }
  }

  const { target, targetType } = validateShortLinkTarget(input.target, input.targetType);
  if (targetType === 'image' && !isKeyAllowedForActor(actor, target)) {
    throw new ShortLinkError('Cannot create short link to an image outside your allowed prefix', 403);
  }

  const explicitSlug = input.slug && input.slug.trim() ? normalizeSlug(input.slug) : '';

  let expiresAt: string | undefined;
  if (input.ttl !== undefined && input.ttl !== '') {
    const sec = parseDurationSeconds(input.ttl);
    expiresAt = new Date(Date.now() + sec * 1000).toISOString();
  } else if (input.expiresAt) {
    const parsed = Date.parse(input.expiresAt);
    if (Number.isNaN(parsed)) {
      throw new ShortLinkError(`Invalid expiresAt timestamp: "${input.expiresAt}"`, 400);
    }
    expiresAt = new Date(parsed).toISOString();
  }

  const mode: ShortLinkMode =
    targetType === 'image'
      ? input.mode === 'redirect'
        ? 'redirect'
        : 'proxy'
      : 'redirect';
  const statusCode =
    input.statusCode === 301 ||
    input.statusCode === 302 ||
    input.statusCode === 307 ||
    input.statusCode === 308
      ? input.statusCode
      : 302;

  const nowIso = new Date().toISOString();
  const ownerId = actorOwnerId(actor);
  const baseFields = {
    target,
    targetType,
    mode,
    statusCode,
    ...(expiresAt ? { expiresAt } : {}),
    disabled: false,
    ...(input.note?.trim() ? { note: input.note.trim().slice(0, 240) } : {}),
    owner: actor.name,
    ownerId,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const putOptions: R2PutOptions = {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    customMetadata: {
      owner: actor.name,
      owner_id: ownerId,
    },
    onlyIf: { etagDoesNotMatch: '*' },
  };

  let record: ShortLinkRecord | null = null;
  if (explicitSlug) {
    const candidate: ShortLinkRecord = { slug: explicitSlug, ...baseFields };
    const written = await bucket.put(
      shortLinkStorageKey(explicitSlug),
      JSON.stringify(candidate, null, 2),
      putOptions,
    );
    if (!written) {
      throw new ShortLinkError(`Short link slug "${explicitSlug}" already exists`, 409);
    }
    record = candidate;
  } else {
    for (let i = 0; i < 8; i++) {
      const slug = generateShortSlug(6);
      const candidate: ShortLinkRecord = { slug, ...baseFields };
      const written = await bucket.put(
        shortLinkStorageKey(slug),
        JSON.stringify(candidate, null, 2),
        putOptions,
      );
      if (written) {
        record = candidate;
        break;
      }
    }
    if (!record) {
      throw new ShortLinkError('Failed to generate unique short link slug', 500);
    }
  }

  invalidateStatsCache();
  return record;
}

export async function handleResolveShortLink(
  request: Request,
  env: WorkerEnv,
  ctx: ExecutionContext | undefined,
  rawSlug: string,
  policy?: PolicyConfig,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  let slug: string;
  try {
    slug = normalizeSlug(rawSlug);
  } catch {
    return new Response('Not Found', { status: 404 });
  }

  const record = await getShortLinkRecord(env.BUCKET, slug);
  if (!record) {
    return new Response('Short link not found', { status: 404 });
  }
  if (record.disabled) {
    return new Response('Short link is disabled', {
      status: 403,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  if (record.expiresAt && Date.parse(record.expiresAt) < Date.now()) {
    return new Response('Short link has expired', {
      status: 410,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  if (record.targetType === 'image') {
    const resolvedPolicy = policy ?? (await loadPolicy(env.BUCKET));
    if (record.mode === 'proxy') {
      return handleServeObject(request, env, ctx, record.target, resolvedPolicy);
    }
    const baseUrl = resolvePublicBaseUrl(request, env, resolvedPolicy);
    const dest = buildPublicUrl(baseUrl, record.target);
    return new Response(null, {
      status: record.statusCode || 302,
      headers: {
        Location: dest,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    });
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(record.target);
  } catch {
    return new Response('Invalid redirect target', { status: 500 });
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return new Response('Invalid redirect target protocol', { status: 400 });
  }

  return new Response(null, {
    status: record.statusCode || 302,
    headers: {
      Location: parsedUrl.toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function decorateLink(record: ShortLinkRecord, baseUrl: string, policy: PolicyConfig) {
  return {
    ...record,
    shortUrl: buildShortUrl(baseUrl, record.slug, policy.shortLinkPrefix),
    targetUrl:
      record.targetType === 'image'
        ? buildPublicUrl(baseUrl, record.target)
        : record.target,
  };
}

export async function handleListLinks(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
): Promise<Response> {
  const url = new URL(request.url);
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const baseUrl = resolvePublicBaseUrl(request, env, policy);
  const targetOwnerId = actorOwnerId(actor);

  const records: ShortLinkRecord[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 5; i++) {
    const listed = await env.BUCKET.list({
      prefix: LINKS_PREFIX,
      limit: 500,
      cursor,
      include: ['customMetadata'],
    } as R2ListOptions);
    const toRead = listed.objects.filter((o) => {
      if (!o.key.endsWith('.json')) return false;
      if (actor.role === 'admin') return true;
      const meta = o.customMetadata;
      if (meta?.owner_id) return meta.owner_id === targetOwnerId;
      if (meta?.owner) return meta.owner === actor.name;
      return true;
    });
    const batch = await Promise.all(
      toRead.map(async (o) => {
        const obj = await env.BUCKET.get(o.key);
        if (!obj) return null;
        try {
          return (await obj.json()) as ShortLinkRecord;
        } catch {
          return null;
        }
      }),
    );

    for (const rec of batch) {
      if (!rec) continue;
      if (!isLinkOwnedByActor(rec, actor)) continue;
      if (q) {
        const hay = `${rec.slug} ${rec.target} ${rec.note || ''} ${rec.owner}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      records.push(rec);
    }

    if (!listed.truncated) break;
    cursor = listed.cursor;
  }

  records.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  return jsonResponse(request, {
    ok: true,
    items: records.map((r) => decorateLink(r, baseUrl, policy)),
    count: records.length,
    ...(actor.role === 'member'
      ? { maxLinks: actor.maxLinks ?? policy.memberMaxLinks }
      : {}),
  });
}

export async function handleCreateLink(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
): Promise<Response> {
  let body: CreateLinkInput;
  try {
    body = (await request.json()) as CreateLinkInput;
  } catch {
    return errorResponse(request, 400, 'Invalid JSON body');
  }

  try {
    const record = await createShortLinkInternal(env.BUCKET, actor, policy, body);
    const baseUrl = resolvePublicBaseUrl(request, env, policy);
    return jsonResponse(
      request,
      { ok: true, link: decorateLink(record, baseUrl, policy) },
      201,
    );
  } catch (err) {
    if (err instanceof ShortLinkError) {
      return errorResponse(request, err.status, err.message, err.code);
    }
    return errorResponse(request, 400, (err as Error).message);
  }
}

export async function handleGetLink(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
  rawSlug: string,
): Promise<Response> {
  let slug: string;
  try {
    slug = normalizeSlug(rawSlug);
  } catch (err) {
    return errorResponse(request, 400, (err as Error).message);
  }

  const record = await getShortLinkRecord(env.BUCKET, slug);
  if (!record) return errorResponse(request, 404, 'Short link not found');
  if (!isLinkOwnedByActor(record, actor)) {
    return errorResponse(request, 403, 'Access denied for this short link');
  }

  const baseUrl = resolvePublicBaseUrl(request, env, policy);
  return jsonResponse(request, { ok: true, link: decorateLink(record, baseUrl, policy) });
}

export async function handlePatchLink(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
  rawSlug: string,
): Promise<Response> {
  let slug: string;
  try {
    slug = normalizeSlug(rawSlug);
  } catch (err) {
    return errorResponse(request, 400, (err as Error).message);
  }

  const record = await getShortLinkRecord(env.BUCKET, slug);
  if (!record) return errorResponse(request, 404, 'Short link not found');
  if (!isLinkOwnedByActor(record, actor)) {
    return errorResponse(request, 403, 'Access denied for this short link');
  }

  let body: {
    target?: string;
    targetType?: ShortLinkTargetType;
    mode?: ShortLinkMode;
    statusCode?: 301 | 302 | 307 | 308;
    ttl?: string | number | null;
    expiresAt?: string | null;
    disabled?: boolean;
    note?: string;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return errorResponse(request, 400, 'Invalid JSON body');
  }

  const next: ShortLinkRecord = { ...record, updatedAt: new Date().toISOString() };
  try {
    if (typeof body.target === 'string') {
      const validated = validateShortLinkTarget(body.target, body.targetType);
      if (validated.targetType === 'image' && !isKeyAllowedForActor(actor, validated.target)) {
        return errorResponse(request, 403, 'Target image is outside your allowed prefix');
      }
      next.target = validated.target;
      next.targetType = validated.targetType;
      if (next.targetType === 'url') next.mode = 'redirect';
    }
    if (body.mode === 'proxy' || body.mode === 'redirect') {
      next.mode = next.targetType === 'image' ? body.mode : 'redirect';
    }
    if (
      body.statusCode === 301 ||
      body.statusCode === 302 ||
      body.statusCode === 307 ||
      body.statusCode === 308
    ) {
      next.statusCode = body.statusCode;
    }
    if (body.ttl === null || body.expiresAt === null) {
      delete next.expiresAt;
    } else if (body.ttl !== undefined && body.ttl !== '') {
      const sec = parseDurationSeconds(body.ttl);
      next.expiresAt = new Date(Date.now() + sec * 1000).toISOString();
    } else if (typeof body.expiresAt === 'string' && body.expiresAt.trim()) {
      const parsed = Date.parse(body.expiresAt);
      if (Number.isNaN(parsed)) throw new Error('Invalid expiresAt timestamp');
      next.expiresAt = new Date(parsed).toISOString();
    }
    if (typeof body.disabled === 'boolean') {
      next.disabled = body.disabled;
    }
    if (typeof body.note === 'string') {
      const note = body.note.trim().slice(0, 240);
      if (note) next.note = note;
      else delete next.note;
    }
  } catch (err) {
    return errorResponse(request, 400, (err as Error).message);
  }

  await env.BUCKET.put(shortLinkStorageKey(slug), JSON.stringify(next, null, 2), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    customMetadata: {
      owner: next.owner,
      owner_id: next.ownerId || next.owner,
    },
  });

  const baseUrl = resolvePublicBaseUrl(request, env, policy);
  return jsonResponse(request, { ok: true, link: decorateLink(next, baseUrl, policy) });
}

export async function handleDeleteLink(
  request: Request,
  env: WorkerEnv,
  _policy: PolicyConfig,
  actor: AuthActor,
  rawSlug: string,
): Promise<Response> {
  let slug: string;
  try {
    slug = normalizeSlug(rawSlug);
  } catch (err) {
    return errorResponse(request, 400, (err as Error).message);
  }

  const record = await getShortLinkRecord(env.BUCKET, slug);
  if (!record) return errorResponse(request, 404, 'Short link not found');
  if (!isLinkOwnedByActor(record, actor)) {
    return errorResponse(request, 403, 'Access denied for this short link');
  }

  await env.BUCKET.delete(shortLinkStorageKey(slug));
  invalidateStatsCache();
  return jsonResponse(request, { ok: true, deleted: slug });
}
