import type { PolicyConfig } from '../shared/types.js';
import { deriveSigningSecret } from '../shared/signing.js';

export interface WorkerEnv {
  BUCKET: R2Bucket;
  ADMIN_TOKEN?: string;
  /** 独立密钥库主密钥（由 setup 自动生成），用于加密存储协作者密钥与派生签名密钥；更换 ADMIN_TOKEN 不会影响它 */
  VAULT_KEY?: string;
  SIGNING_SECRET?: string;
  ACCOUNT_NAME?: string;
  R2_BUCKET_NAME?: string;
  PUBLIC_BASE_URL?: string;
  CF_ACCOUNT_ID?: string;
  CF_API_TOKEN?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_ALLOWED_USERS?: string;
  ASSETS?: Fetcher;
}

export function isGithubOAuthConfigured(env: WorkerEnv): boolean {
  return Boolean(env.GITHUB_CLIENT_ID?.trim() && env.GITHUB_CLIENT_SECRET?.trim());
}

/**
 * 解析用于 AES-256-GCM 加密协作者密钥和派生内部签名的主密钥。
 * 优先使用独立的 VAULT_KEY，未配置时平滑回退到 ADMIN_TOKEN。
 */
export function resolveVaultSecret(env: WorkerEnv): string | undefined {
  if (env.VAULT_KEY && env.VAULT_KEY.trim()) {
    return env.VAULT_KEY.trim();
  }
  if (env.ADMIN_TOKEN && env.ADMIN_TOKEN.trim()) {
    return env.ADMIN_TOKEN.trim();
  }
  return undefined;
}

export async function resolveSigningSecret(env: WorkerEnv): Promise<string | undefined> {
  if (env.SIGNING_SECRET && env.SIGNING_SECRET.trim()) {
    return env.SIGNING_SECRET.trim();
  }
  const vault = resolveVaultSecret(env);
  if (vault) {
    return deriveSigningSecret(vault);
  }
  return undefined;
}

export function resolvePublicBaseUrl(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
): string {
  if (policy.publicBaseUrl) return policy.publicBaseUrl.replace(/\/+$/, '');
  if (env.PUBLIC_BASE_URL && env.PUBLIC_BASE_URL.trim()) {
    return env.PUBLIC_BASE_URL.trim().replace(/\/+$/, '');
  }
  return new URL(request.url).origin;
}

export function apiCorsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-CFBed-Token, X-Filename',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export function jsonResponse(
  request: Request,
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...apiCorsHeaders(request),
      ...extraHeaders,
    },
  });
}

export function errorResponse(
  request: Request,
  status: number,
  message: string,
  code?: string,
): Response {
  return jsonResponse(
    request,
    {
      ok: false,
      error: message,
      ...(code ? { code } : {}),
    },
    status,
  );
}

export function getDefaultCache(): Cache | null {
  try {
    const cachesObj = globalThis.caches as (CacheStorage & { default?: Cache }) | undefined;
    return cachesObj?.default ?? null;
  } catch {
    return null;
  }
}

export async function purgeEdgeCache(origin: string, key: string): Promise<void> {
  const cache = getDefaultCache();
  if (!cache) return;
  const encoded = key
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
  const cacheUrl = `${origin.replace(/\/+$/, '')}/${encoded}`;
  try {
    await cache.delete(new Request(cacheUrl, { method: 'GET' }));
  } catch {
    // 忽略本地非标准 cache 环境下的驱逐异常
  }
}
