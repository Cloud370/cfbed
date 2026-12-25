import { sha256Hex, timingSafeEqualStr } from '../shared/signing.js';
import type { AuthActor, PolicyConfig } from '../shared/types.js';
import type { WorkerEnv } from './env.js';
import { getMemberRecord } from './users.js';

export type AuthResult =
  | { ok: true; actor: AuthActor }
  | { ok: false; status: 401 | 503; error: string };

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get('Authorization');
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && match[1]) return match[1].trim();
  }
  const alt = request.headers.get('X-CFBed-Token');
  if (alt && alt.trim()) return alt.trim();
  return null;
}

export async function authenticateRequest(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
): Promise<AuthResult> {
  const adminToken = env.ADMIN_TOKEN?.trim();
  if (!adminToken) {
    return {
      ok: false,
      status: 503,
      error: 'Service is missing ADMIN_TOKEN secret. Run `npm run setup` to initialize.',
    };
  }
  const provided = extractBearerToken(request);
  if (!provided) {
    return { ok: false, status: 401, error: 'Missing Authorization Bearer token' };
  }

  if (await timingSafeEqualStr(provided, adminToken)) {
    return {
      ok: true,
      actor: {
        role: 'admin',
        name: env.ACCOUNT_NAME?.trim() || 'admin',
        displayName: env.ACCOUNT_NAME?.trim() || 'admin',
      },
    };
  }

  // 统一协作者令牌：cfbu_<memberId>.<secret>，单次 O(1) R2 读取验签
  const memberMatch = /^cfbu_([a-z0-9_-]{3,40})\.[A-Za-z0-9_-]{16,}$/.exec(provided);
  if (memberMatch) {
    const memberId = memberMatch[1]!;
    const user = await getMemberRecord(env.BUCKET, memberId);
    if (user && !user.disabled) {
      const hash = await sha256Hex(provided);
      if (await timingSafeEqualStr(hash, user.tokenHash)) {
        return {
          ok: true,
          actor: {
            role: 'member',
            name: `u:${user.username}`,
            displayName: user.displayName || user.username,
            memberId: user.id,
            source: user.source,
            ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
            allowedPrefix: user.allowedPrefix,
            quotaMb: user.quotaMb !== undefined ? user.quotaMb : policy.memberQuotaMb,
            maxLinks: policy.memberMaxLinks,
          },
        };
      }
    }
    return { ok: false, status: 401, error: 'Invalid or disabled member access token' };
  }

  return { ok: false, status: 401, error: 'Invalid access token' };
}

export function isKeyAllowedForActor(actor: AuthActor, key: string): boolean {
  if (actor.role === 'admin' || !actor.allowedPrefix) return true;
  return key.startsWith(actor.allowedPrefix);
}

/**
 * 统一协作者的相对分组与目录前缀约束：
 * - 空前缀 -> 自身专属目录 `u/<username>/`
 * - 已以自身目录开头 -> 放行
 * - 试图跨入他人 `u/<other>/` 目录 -> 返回 null（403）
 * - 相对子分组（如 `blog/`）-> 自动归入 `u/<username>/blog/`，与上传行为完全一致
 */
export function constrainPrefixForActor(actor: AuthActor, requestedPrefix: string): string | null {
  if (actor.role === 'admin' || !actor.allowedPrefix) {
    return requestedPrefix;
  }
  if (!requestedPrefix) {
    return actor.allowedPrefix;
  }
  if (requestedPrefix.startsWith(actor.allowedPrefix)) {
    return requestedPrefix;
  }
  if (requestedPrefix.startsWith('u/')) {
    return null;
  }
  return `${actor.allowedPrefix}${requestedPrefix}`;
}
