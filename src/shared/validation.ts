import {
  INTERNAL_PREFIX,
  RESERVED_ROOT_SEGMENTS,
  RESERVED_SLUGS,
} from './constants.js';
import type { PolicyConfig, ShortLinkTargetType } from './types.js';

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  apng: 'image/apng',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  pdf: 'application/pdf',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
  'image/apng': 'apng',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'application/pdf': 'pdf',
};

/** 允许安全内联渲染而无需强 sandbox 的静态媒体类型 */
const SAFE_INLINE_MEDIA_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/avif',
  'image/gif',
  'image/apng',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/bmp',
  'image/tiff',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
]);

export function baseMime(contentType: string | undefined | null): string {
  if (!contentType) return 'application/octet-stream';
  return contentType.split(';')[0]!.trim().toLowerCase() || 'application/octet-stream';
}

export function isSafeInlineMime(contentType: string | undefined | null): boolean {
  return SAFE_INLINE_MEDIA_MIMES.has(baseMime(contentType));
}

export function detectMimeType(filenameOrKey: string): string {
  const dot = filenameOrKey.lastIndexOf('.');
  if (dot < 0 || dot === filenameOrKey.length - 1) {
    return 'application/octet-stream';
  }
  const ext = filenameOrKey.slice(dot + 1).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

export function extensionFromMime(contentType: string | undefined | null): string {
  return EXT_BY_MIME[baseMime(contentType)] ?? 'bin';
}

export function extractExtension(key: string): string {
  const slash = key.lastIndexOf('/');
  const base = slash >= 0 ? key.slice(slash + 1) : key;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '(none)';
  return base.slice(dot + 1).toLowerCase();
}

/**
 * 规范化并严格校验用户对象 Key：
 * - 去掉前导斜杠
 * - 拒绝空路径、"."、".."、连续斜杠、反斜杠、控制字符、查询/锚点字符
 * - 拒绝内部保留前缀与站点保留一级路径（防止与 /api, /s, /_ui, /index.html 等冲突）
 */
export function normalizeObjectKey(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+/, '');
  if (!trimmed) {
    throw new Error('Object key cannot be empty');
  }
  if (trimmed.length > 512) {
    throw new Error('Object key is too long (max 512 chars)');
  }
  if (/[\x00-\x1f\x7f\\?#]/.test(trimmed)) {
    throw new Error(`Object key contains forbidden characters: "${raw}"`);
  }
  if (trimmed.endsWith('/')) {
    throw new Error('Object key cannot end with "/"');
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Invalid path segment in object key: "${raw}"`);
    }
  }
  const first = segments[0]!.toLowerCase();
  if (trimmed.startsWith(INTERNAL_PREFIX) || RESERVED_ROOT_SEGMENTS.has(first)) {
    throw new Error(`Path prefix "${segments[0]}" is reserved by cfbed`);
  }
  return segments.join('/');
}

/**
 * 规范化目录/分组前缀：允许空字符串，非空时保证不以 "/" 开头且以 "/" 结尾。
 */
export function normalizePrefix(raw: string | undefined | null, allowReserved = false): string {
  if (!raw) return '';
  const cleaned = raw.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned) return '';
  if (cleaned.length > 256 || /[\x00-\x1f\x7f\\?#]/.test(cleaned)) {
    throw new Error(`Invalid prefix: "${raw}"`);
  }
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Invalid segment in prefix: "${raw}"`);
    }
  }
  if (!allowReserved) {
    const first = segments[0]!.toLowerCase();
    if (RESERVED_ROOT_SEGMENTS.has(first)) {
      throw new Error(`Prefix "${segments[0]}" is reserved by cfbed`);
    }
  }
  return `${segments.join('/')}/`;
}

/**
 * 从对象 Key 中提取“零数据库分组名”：
 * - "blog/2026-12/hero.webp" -> "blog"
 * - "u/alice/2026-12/shot.png" -> "u/alice"（所有协作者统一二级分组）
 * - "logo.png" -> "default"
 */
export function extractGroupFromKey(key: string): string {
  const parts = key.split('/');
  if (parts.length <= 1) return 'default';
  if ((parts[0] === 'u' || parts[0] === 'friends' || parts[0] === 'gh') && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0]!;
}

/**
 * 规范化协作者用户名（用于拼接专属目录 `u/<username>/`）。
 */
export function normalizeMemberUsername(raw: string, fallback = 'user'): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 36);
  return clean || fallback;
}

/**
 * 计算按路径分组移动后的新 Key：
 * - 目标为 default 或空字符串时，移到根目录（仅保留文件名），确保分组归为 default；
 * - 否则替换旧分组前缀并保留后续子路径（如 YYYY-MM/file.webp）。
 */
export function computeMovedKeyForGroup(key: string, moveToGroup: string): string {
  const targetGroup = moveToGroup.trim();
  const parts = key.split('/');
  const basename = parts[parts.length - 1]!;
  if (!targetGroup || targetGroup === 'default') {
    return normalizeObjectKey(basename);
  }
  const currentGroup = extractGroupFromKey(key);
  const rest =
    currentGroup === 'default'
      ? key
      : key.slice(currentGroup.length + 1) || basename;
  return normalizeObjectKey(`${normalizePrefix(targetGroup)}${rest}`);
}

export function decodeMetadataValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function encodeMetadataValue(value: string): string {
  // 对含非 ASCII 或控制字符的元数据安全编码，避免 S3 HTTP Header ByteString 报错
  if (/^[\x20-\x7e]*$/.test(value) && !value.includes('%')) {
    return value;
  }
  return encodeURIComponent(value);
}

export function isKeyInPrivatePrefix(key: string, privatePrefixes: string[]): boolean {
  for (const raw of privatePrefixes) {
    const prefix = raw.endsWith('/') ? raw : `${raw}/`;
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

export function normalizeSlug(raw: string): string {
  const slug = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(slug)) {
    throw new Error('Short link slug must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/');
  }
  if (RESERVED_SLUGS.has(slug.toLowerCase())) {
    throw new Error(`Short link slug "${slug}" is reserved`);
  }
  return slug;
}

export function validateShortLinkTarget(
  rawTarget: string,
  explicitType?: ShortLinkTargetType,
): { target: string; targetType: ShortLinkTargetType } {
  const trimmed = rawTarget.trim();
  if (!trimmed) {
    throw new Error('Short link target cannot be empty');
  }
  const looksLikeUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const targetType: ShortLinkTargetType = explicitType ?? (looksLikeUrl ? 'url' : 'image');

  if (targetType === 'url') {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid target URL: "${trimmed}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http:// and https:// URLs are allowed for short links');
    }
    return { target: parsed.toString(), targetType: 'url' };
  }

  return { target: normalizeObjectKey(trimmed), targetType: 'image' };
}

export function normalizeRefererRule(raw: string): string {
  let cleaned = raw.trim().toLowerCase();
  if (!cleaned) return '';
  if (cleaned.includes('://')) {
    try {
      cleaned = new URL(cleaned).hostname.toLowerCase();
    } catch {
      throw new Error(`Invalid referer rule: "${raw}"`);
    }
  }
  cleaned = cleaned.replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  const wildcard = cleaned.startsWith('*.');
  const host = wildcard ? cleaned.slice(2) : cleaned;
  if (!host || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(host)) {
    throw new Error(`Invalid referer domain: "${raw}"`);
  }
  return wildcard ? `*.${host}` : host;
}

/**
 * 判断请求的 Referer 是否通过外链白名单校验。
 */
export function matchesReferer(
  refererHeader: string | null,
  allowedReferers: string[],
  allowEmptyReferer: boolean,
  selfHostname?: string,
): boolean {
  if (!allowedReferers.length) return true;
  if (!refererHeader || !refererHeader.trim()) {
    return allowEmptyReferer;
  }
  let host: string;
  try {
    host = new URL(refererHeader).hostname.toLowerCase();
  } catch {
    return false;
  }
  // 始终允许管理页同域自身预览图片
  if (selfHostname && host === selfHostname.toLowerCase()) {
    return true;
  }
  for (const rawRule of allowedReferers) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1); // ".example.com"
      if (host.endsWith(suffix) && host.length > suffix.length) {
        return true;
      }
    } else if (host === rule) {
      return true;
    }
  }
  return false;
}

const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateShortSlug(length = 6): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += SLUG_ALPHABET[bytes[i]! % SLUG_ALPHABET.length];
  }
  return out;
}

export function sanitizeBaseName(filename: string): string {
  const base = filename
    .replace(/\\/g, '/')
    .split('/')
    .pop()!
    .replace(/\.[^.]+$/, '')
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .toLowerCase();
  return base || 'file';
}

export function generateObjectKey(opts: {
  filename?: string;
  contentType?: string;
  group?: string;
  prefix?: string;
  flat?: boolean;
  now?: Date;
}): string {
  const now = opts.now ?? new Date();
  const ext =
    opts.filename && opts.filename.includes('.')
      ? opts.filename.split('.').pop()!.toLowerCase().replace(/[^a-z0-9]/g, '') || extensionFromMime(opts.contentType)
      : extensionFromMime(opts.contentType);
  const stem = sanitizeBaseName(opts.filename || 'img');
  const suffix = generateShortSlug(6).toLowerCase();

  let dirPrefix = '';
  if (opts.prefix) {
    dirPrefix = normalizePrefix(opts.prefix);
  } else if (opts.group && opts.group !== 'default') {
    dirPrefix = normalizePrefix(opts.group);
  }

  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const path = opts.flat
    ? `${dirPrefix}${stem}-${suffix}.${ext}`
    : `${dirPrefix}${ym}/${stem}-${suffix}.${ext}`;

  return normalizeObjectKey(path);
}

export function encodePathSegments(key: string): string {
  return key
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function buildPublicUrl(baseUrl: string, key: string): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  return `${normalizedBase}/${encodePathSegments(key)}`;
}

export function buildShortUrl(baseUrl: string, slug: string, shortLinkPrefix = '/s/'): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const prefix = shortLinkPrefix.startsWith('/') ? shortLinkPrefix : `/${shortLinkPrefix}`;
  const cleanPrefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return `${normalizedBase}${cleanPrefix}${encodeURIComponent(slug)}`;
}

export function sanitizePublicBaseUrl(raw: string | undefined | null): string {
  if (!raw || !raw.trim()) return '';
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid publicBaseUrl: "${raw}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('publicBaseUrl must start with http:// or https://');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export function sanitizePolicyPatch(
  current: PolicyConfig,
  patch: Partial<PolicyConfig>,
): PolicyConfig {
  const next: PolicyConfig = {
    ...current,
    updatedAt: new Date().toISOString(),
  };

  if (typeof patch.publicAccess === 'boolean') {
    next.publicAccess = patch.publicAccess;
  }
  if (typeof patch.allowEmptyReferer === 'boolean') {
    next.allowEmptyReferer = patch.allowEmptyReferer;
  }
  if (Array.isArray(patch.allowedReferers)) {
    const dedup = new Set<string>();
    for (const item of patch.allowedReferers) {
      if (typeof item !== 'string') continue;
      const norm = normalizeRefererRule(item);
      if (norm) dedup.add(norm);
    }
    next.allowedReferers = [...dedup];
  }
  if (Array.isArray(patch.privatePrefixes)) {
    const dedup = new Set<string>();
    for (const item of patch.privatePrefixes) {
      if (typeof item !== 'string') continue;
      const norm = normalizePrefix(item);
      if (norm) dedup.add(norm);
    }
    next.privatePrefixes = [...dedup];
  }
  if (typeof patch.cacheMaxAge === 'number' && Number.isFinite(patch.cacheMaxAge)) {
    const clamped = Math.max(0, Math.min(31_536_000, Math.floor(patch.cacheMaxAge)));
    next.cacheMaxAge = clamped;
  }
  if (typeof patch.defaultGroup === 'string') {
    const cleaned = patch.defaultGroup.trim();
    next.defaultGroup = cleaned && cleaned !== 'default' ? normalizePrefix(cleaned).slice(0, -1) : '';
  }
  if (typeof patch.publicBaseUrl === 'string') {
    next.publicBaseUrl = sanitizePublicBaseUrl(patch.publicBaseUrl);
  }
  if (typeof patch.shortLinkPrefix === 'string') {
    const cleaned = patch.shortLinkPrefix.trim();
    if (!/^\/[a-zA-Z0-9_-]+\/$/.test(cleaned)) {
      throw new Error('shortLinkPrefix must look like "/s/"');
    }
    next.shortLinkPrefix = cleaned;
  }
  if (typeof patch.githubLoginEnabled === 'boolean') {
    next.githubLoginEnabled = patch.githubLoginEnabled;
  }
  if (typeof patch.memberQuotaMb === 'number' && Number.isFinite(patch.memberQuotaMb)) {
    next.memberQuotaMb = Math.max(0, Math.min(100_000, Math.floor(patch.memberQuotaMb)));
  }
  if (typeof patch.memberMaxLinks === 'number' && Number.isFinite(patch.memberMaxLinks)) {
    next.memberMaxLinks = Math.max(-1, Math.min(10_000, Math.floor(patch.memberMaxLinks)));
  }

  return next;
}
