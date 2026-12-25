import { POLICY_KEY } from '../shared/constants.js';
import { createDefaultPolicy, type PolicyConfig } from '../shared/types.js';

/**
 * 保留导出以兼容既有测试调用。
 * 策略直接从强一致的 R2 读取（约 300 字节），避免 Cloudflare Workers 多 Isolate 间
 * 模块内存缓存不同步导致防盗链规则、私有前缀或协作者配额延迟生效。
 */
export function invalidatePolicyCache(): void {
  // no-op: always read strongly consistent policy from R2
}

function mergePolicy(raw: unknown): PolicyConfig {
  const base = createDefaultPolicy();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Partial<PolicyConfig>;
  return {
    version: 2,
    publicAccess: typeof obj.publicAccess === 'boolean' ? obj.publicAccess : base.publicAccess,
    allowedReferers: Array.isArray(obj.allowedReferers)
      ? obj.allowedReferers.filter((v): v is string => typeof v === 'string')
      : base.allowedReferers,
    allowEmptyReferer:
      typeof obj.allowEmptyReferer === 'boolean' ? obj.allowEmptyReferer : base.allowEmptyReferer,
    privatePrefixes: Array.isArray(obj.privatePrefixes)
      ? obj.privatePrefixes.filter((v): v is string => typeof v === 'string')
      : base.privatePrefixes,
    cacheMaxAge:
      typeof obj.cacheMaxAge === 'number' && Number.isFinite(obj.cacheMaxAge)
        ? obj.cacheMaxAge
        : base.cacheMaxAge,
    defaultGroup: typeof obj.defaultGroup === 'string' ? obj.defaultGroup : base.defaultGroup,
    publicBaseUrl: typeof obj.publicBaseUrl === 'string' ? obj.publicBaseUrl : base.publicBaseUrl,
    shortLinkPrefix:
      typeof obj.shortLinkPrefix === 'string' && obj.shortLinkPrefix.startsWith('/')
        ? obj.shortLinkPrefix
        : base.shortLinkPrefix,
    githubLoginEnabled:
      typeof obj.githubLoginEnabled === 'boolean'
        ? obj.githubLoginEnabled
        : base.githubLoginEnabled,
    memberQuotaMb:
      typeof obj.memberQuotaMb === 'number' && Number.isFinite(obj.memberQuotaMb)
        ? Math.max(0, Math.min(100_000, Math.floor(obj.memberQuotaMb)))
        : base.memberQuotaMb,
    memberMaxLinks:
      typeof obj.memberMaxLinks === 'number' && Number.isFinite(obj.memberMaxLinks)
        ? Math.max(-1, Math.min(10_000, Math.floor(obj.memberMaxLinks)))
        : base.memberMaxLinks,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : base.updatedAt,
  };
}

export async function loadPolicy(bucket: R2Bucket, _force = false): Promise<PolicyConfig> {
  const obj = await bucket.get(POLICY_KEY);
  if (!obj) {
    return createDefaultPolicy();
  }
  try {
    const parsed = await obj.json();
    return mergePolicy(parsed);
  } catch {
    return createDefaultPolicy();
  }
}

export async function savePolicy(bucket: R2Bucket, policy: PolicyConfig): Promise<PolicyConfig> {
  const normalized: PolicyConfig = {
    ...policy,
    version: 2,
    updatedAt: new Date().toISOString(),
  };
  await bucket.put(POLICY_KEY, JSON.stringify(normalized, null, 2), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });
  return normalized;
}
