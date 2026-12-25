import { INTERNAL_PREFIX, USERS_PREFIX } from '../shared/constants.js';
import {
  decryptVaultSecret,
  encryptVaultSecret,
  fromBase64Url,
  randomToken,
  sha256Hex,
  signObjectPath,
  timingSafeEqualStr,
  toBase64Url,
  verifyObjectSignature,
} from '../shared/signing.js';
import type { MemberRecord, PolicyConfig } from '../shared/types.js';
import { normalizeMemberUsername } from '../shared/validation.js';
import {
  errorResponse,
  isGithubOAuthConfigured,
  jsonResponse,
  purgeEdgeCache,
  resolveSigningSecret,
  resolveVaultSecret,
  type WorkerEnv,
} from './env.js';
import { invalidateStatsCache } from './stats.js';

const OAUTH_COOKIE_NAME = 'cfbed_gh_state';
const OAUTH_STATE_TTL_SEC = 600;
const MEMBER_ID_PATTERN = /^[a-z0-9_-]{3,40}$/;
const PREFIX_CLAIM_DIR = `${INTERNAL_PREFIX}claims/`;

const ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function generateMemberId(): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  let out = 'm_';
  for (let i = 0; i < bytes.length; i++) {
    out += ID_ALPHABET[bytes[i]! % ID_ALPHABET.length];
  }
  return out;
}

export function memberStorageKey(memberId: string): string {
  return `${USERS_PREFIX}${memberId}.json`;
}

function prefixClaimKey(username: string): string {
  return `${PREFIX_CLAIM_DIR}${username}.json`;
}

export async function getMemberRecordWithEtag(
  bucket: R2Bucket,
  memberId: string,
): Promise<{ record: MemberRecord; etag: string } | null> {
  if (!MEMBER_ID_PATTERN.test(memberId)) return null;
  const obj = await bucket.get(memberStorageKey(memberId));
  if (!obj) return null;
  try {
    const record = (await obj.json()) as MemberRecord;
    return { record, etag: obj.etag };
  } catch {
    return null;
  }
}

export async function getMemberRecord(
  bucket: R2Bucket,
  memberId: string,
): Promise<MemberRecord | null> {
  const found = await getMemberRecordWithEtag(bucket, memberId);
  return found ? found.record : null;
}

async function listAllMemberRecords(bucket: R2Bucket): Promise<MemberRecord[]> {
  const users: MemberRecord[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 5; i++) {
    const listed = await bucket.list({ prefix: USERS_PREFIX, limit: 500, cursor });
    const batch = await Promise.all(
      listed.objects
        .filter((o) => o.key.endsWith('.json'))
        .map(async (o) => {
          const obj = await bucket.get(o.key);
          if (!obj) return null;
          try {
            return (await obj.json()) as MemberRecord;
          } catch {
            return null;
          }
        }),
    );
    for (const u of batch) {
      if (u && u.id && u.allowedPrefix) users.push(u);
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return users;
}

async function hasExistingObjectsUnderPrefix(bucket: R2Bucket, prefix: string): Promise<boolean> {
  const listed = await bucket.list({ prefix, limit: 1 });
  return listed.objects.length > 0;
}

/**
 * 为新协作者原子认领唯一专属目录 `u/<username>/`：
 * 1. 跳过已有活跃成员占用的目录；
 * 2. 跳过 R2 中仍有残留文件的旧目录（防止删除保留文件后，同名新成员继承前任私有文件）；
 * 3. 使用 R2 条件创建（`onlyIf: { etagDoesNotMatch: '*' }`）在 `_cfbed/claims/<username>.json` 落锁，防并发同名冲突。
 */
async function claimUniqueUsername(
  bucket: R2Bucket,
  desiredBase: string,
  memberId: string,
): Promise<string> {
  const existing = await listAllMemberRecords(bucket);
  const takenUsernames = new Set(
    existing
      .filter((u) => u.id !== memberId)
      .map((u) => u.username.toLowerCase()),
  );

  const candidates: string[] = [desiredBase];
  for (let i = 2; i <= 30; i++) {
    candidates.push(`${desiredBase.slice(0, 32)}-${i}`);
  }
  for (let i = 0; i < 5; i++) {
    candidates.push(`${desiredBase.slice(0, 28)}-${generateMemberId().slice(2, 7)}`);
  }

  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    if (takenUsernames.has(lower)) continue;
    if (await hasExistingObjectsUnderPrefix(bucket, `u/${lower}/`)) continue;

    const claimed = await bucket.put(
      prefixClaimKey(lower),
      JSON.stringify({ memberId, prefix: `u/${lower}/`, createdAt: new Date().toISOString() }),
      {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
        onlyIf: { etagDoesNotMatch: '*' },
      },
    );
    if (claimed) {
      return lower;
    }
  }

  const fallback = `${desiredBase.slice(0, 24)}-${generateMemberId().slice(2)}`;
  await bucket.put(
    prefixClaimKey(fallback),
    JSON.stringify({ memberId, prefix: `u/${fallback}/`, createdAt: new Date().toISOString() }),
    { httpMetadata: { contentType: 'application/json; charset=utf-8' } },
  );
  return fallback;
}

function toBase64UrlJson(value: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function fromBase64UrlJson<T>(raw: string): T | null {
  const bytes = fromBase64Url(raw);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get('Cookie');
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

function redirectToUiError(
  origin: string,
  code: string,
  message: string,
  clearCookie?: string,
): Response {
  const payload = toBase64UrlJson({ code, message });
  const headers = new Headers({
    Location: `${origin}/#oauth_error=${payload}`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  if (clearCookie) headers.append('Set-Cookie', clearCookie);
  return new Response(null, { status: 302, headers });
}

function publicMemberView(
  user: MemberRecord,
  policy: PolicyConfig,
  usage?: { count: number; bytes: number },
) {
  const effectiveQuotaMb = user.quotaMb !== undefined ? user.quotaMb : policy.memberQuotaMb;
  return {
    id: user.id,
    source: user.source,
    username: user.username,
    displayName: user.displayName || user.username,
    ...(user.githubId ? { githubId: user.githubId } : {}),
    avatarUrl: user.avatarUrl || '',
    allowedPrefix: user.allowedPrefix,
    group: user.allowedPrefix.replace(/\/+$/, ''),
    disabled: Boolean(user.disabled),
    quotaMb: user.quotaMb ?? null,
    effectiveQuotaMb,
    hasStoredSecret: Boolean(user.encryptedToken),
    createdAt: user.createdAt,
    lastActiveAt: user.lastActiveAt,
    objectCount: usage?.count ?? 0,
    totalBytes: usage?.bytes ?? 0,
  };
}

interface OAuthStatePayload {
  nonce: string;
  exp: number;
  cliCode?: string;
}

export async function handleGithubOAuthStart(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
): Promise<Response> {
  const url = new URL(request.url);
  if (!isGithubOAuthConfigured(env)) {
    return errorResponse(request, 503, 'GitHub OAuth is not configured on this instance');
  }
  if (!policy.githubLoginEnabled) {
    return redirectToUiError(url.origin, 'disabled', '管理员已暂停 GitHub 登录');
  }
  const secret = await resolveSigningSecret(env);
  if (!secret) {
    return errorResponse(request, 503, 'Service is missing ADMIN_TOKEN secret');
  }

  let cliCode: string | undefined;
  const rawCliCode = (url.searchParams.get('cli_code') || '').trim();
  if (rawCliCode) {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(rawCliCode)) {
      return errorResponse(request, 400, 'Invalid cli_code');
    }
    cliCode = rawCliCode;
  }

  const nonce = randomToken('', 16);
  const exp = Math.floor(Date.now() / 1000) + OAUTH_STATE_TTL_SEC;
  const stateObj: OAuthStatePayload = {
    nonce,
    exp,
    ...(cliCode ? { cliCode } : {}),
  };
  const encodedPayload = toBase64UrlJson(stateObj);
  const sig = await signObjectPath(`oauth:gh:${encodedPayload}`, exp, secret);
  const state = `${encodedPayload}.${sig}`;

  const callbackUrl = `${url.origin}/api/auth/github/callback`;
  const ghUrl = new URL('https://github.com/login/oauth/authorize');
  ghUrl.searchParams.set('client_id', env.GITHUB_CLIENT_ID!.trim());
  ghUrl.searchParams.set('redirect_uri', callbackUrl);
  ghUrl.searchParams.set('scope', 'read:user');
  ghUrl.searchParams.set('state', state);

  const isHttps = url.protocol === 'https:';
  const cookie = `${OAUTH_COOKIE_NAME}=${nonce}; HttpOnly; SameSite=Lax; Path=/api/auth/github; Max-Age=${OAUTH_STATE_TTL_SEC}${isHttps ? '; Secure' : ''}`;

  return new Response(null, {
    status: 302,
    headers: {
      Location: ghUrl.toString(),
      'Set-Cookie': cookie,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export async function handleGithubOAuthCallback(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
): Promise<Response> {
  const url = new URL(request.url);
  const isHttps = url.protocol === 'https:';
  const clearCookie = `${OAUTH_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/api/auth/github; Max-Age=0${isHttps ? '; Secure' : ''}`;

  if (!isGithubOAuthConfigured(env)) {
    return redirectToUiError(url.origin, 'unconfigured', '本站未开启 GitHub 登录', clearCookie);
  }
  if (!policy.githubLoginEnabled) {
    return redirectToUiError(url.origin, 'disabled', '管理员已暂停 GitHub 登录', clearCookie);
  }

  const ghError = url.searchParams.get('error');
  if (ghError) {
    return redirectToUiError(
      url.origin,
      ghError,
      ghError === 'access_denied' ? '已取消 GitHub 授权' : `GitHub 授权失败：${ghError}`,
      clearCookie,
    );
  }

  const code = url.searchParams.get('code') || '';
  const stateRaw = url.searchParams.get('state') || '';
  const dot = stateRaw.lastIndexOf('.');
  if (!code || dot <= 0) {
    return redirectToUiError(url.origin, 'invalid_state', '授权参数缺失或无效，请重新登录', clearCookie);
  }

  const encodedPayload = stateRaw.slice(0, dot);
  const sig = stateRaw.slice(dot + 1);
  const payload = fromBase64UrlJson<OAuthStatePayload>(encodedPayload);
  const signingSecret = await resolveSigningSecret(env);
  const vaultSecret = resolveVaultSecret(env);
  if (!payload || !signingSecret || !vaultSecret) {
    return redirectToUiError(url.origin, 'invalid_state', '授权状态校验失败，请重新登录', clearCookie);
  }

  const validSig = await verifyObjectSignature(
    `oauth:gh:${encodedPayload}`,
    String(payload.exp),
    sig,
    signingSecret,
  );
  const cookieNonce = readCookie(request, OAUTH_COOKIE_NAME);
  if (!validSig || !cookieNonce || !(await timingSafeEqualStr(cookieNonce, payload.nonce))) {
    return redirectToUiError(url.origin, 'invalid_state', '登录会话已过期或状态不匹配，请重试', clearCookie);
  }

  // 1. 用 code 换取 GitHub access_token（按 RFC 6749 使用 form-urlencoded，遇到偶发 5xx/429 自动重试一次）
  const callbackUrl = `${url.origin}/api/auth/github/callback`;
  const tokenBody = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID!.trim(),
    client_secret: env.GITHUB_CLIENT_SECRET!.trim(),
    code,
    redirect_uri: callbackUrl,
  }).toString();

  let tokenRes: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'cfbed/0.2.0',
        },
        body: tokenBody,
        redirect: 'manual',
      });
      if (tokenRes.ok || (tokenRes.status < 500 && tokenRes.status !== 429)) {
        break;
      }
    } catch {
      tokenRes = null;
    }
  }
  if (!tokenRes || !tokenRes.ok) {
    const statusHint = tokenRes ? `（HTTP ${tokenRes.status}）` : '（网络超时）';
    return redirectToUiError(
      url.origin,
      'token_exchange',
      `无法从 GitHub 获取访问令牌${statusHint}，请稍后重试`,
      clearCookie,
    );
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: string; error?: string };
  if (!tokenJson.access_token) {
    return redirectToUiError(
      url.origin,
      tokenJson.error || 'token_exchange',
      'GitHub 令牌交换失败，请重新发起登录',
      clearCookie,
    );
  }

  // 2. 获取 GitHub 用户资料
  const userRes = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${tokenJson.access_token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'cfbed',
    },
    redirect: 'manual',
  });
  if (!userRes.ok) {
    return redirectToUiError(url.origin, 'user_fetch', '无法读取 GitHub 用户资料', clearCookie);
  }
  const ghUser = (await userRes.json()) as {
    id?: number | string;
    login?: string;
    name?: string | null;
    avatar_url?: string | null;
  };

  const githubId = String(ghUser.id ?? '').trim();
  const login = String(ghUser.login ?? '').trim();
  if (!/^\d{1,20}$/.test(githubId) || !login) {
    return redirectToUiError(url.origin, 'invalid_user', 'GitHub 返回了无效的用户标识', clearCookie);
  }

  // 3. 可选用户名白名单校验
  if (env.GITHUB_ALLOWED_USERS && env.GITHUB_ALLOWED_USERS.trim()) {
    const allowed = new Set(
      env.GITHUB_ALLOWED_USERS.split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    if (allowed.size > 0 && !allowed.has(login.toLowerCase())) {
      return redirectToUiError(
        url.origin,
        'not_allowed',
        `账号 @${login} 不在本站允许的 GitHub 协作者名单内`,
        clearCookie,
      );
    }
  }

  // 4. 条件更新统一协作者记录 `_cfbed/users/gh_<githubId>.json`（防覆盖管理员并发执行的禁用或重置密钥）
  const memberId = `gh_${githubId}`;
  let record: MemberRecord | null = null;
  let rawToken: string | null = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await getMemberRecordWithEtag(env.BUCKET, memberId);
    const existing = found?.record;
    if (existing?.disabled) {
      return redirectToUiError(
        url.origin,
        'user_disabled',
        `账号 @${login} 已被管理员停用`,
        clearCookie,
      );
    }

    let candidateToken: string | null = null;
    if (existing?.encryptedToken) {
      const dec = await decryptVaultSecret(existing.encryptedToken, vaultSecret);
      if (dec && (await timingSafeEqualStr(await sha256Hex(dec), existing.tokenHash))) {
        candidateToken = dec;
      }
    }
    let tokenHash = existing?.tokenHash || '';
    let encryptedToken = existing?.encryptedToken;
    if (!candidateToken) {
      candidateToken = `cfbu_${memberId}.${randomToken('', 24)}`;
      tokenHash = await sha256Hex(candidateToken);
      encryptedToken = await encryptVaultSecret(candidateToken, vaultSecret);
    }

    const nowIso = new Date().toISOString();
    const username =
      existing?.username ||
      (await claimUniqueUsername(
        env.BUCKET,
        normalizeMemberUsername(login, `gh-${githubId}`),
        memberId,
      ));
    const allowedPrefix = existing?.allowedPrefix || `u/${username}/`;

    const nextRecord: MemberRecord = {
      id: memberId,
      source: 'github',
      username,
      displayName: ghUser.name ? String(ghUser.name).slice(0, 64) : login,
      githubId,
      ...(ghUser.avatar_url && /^https:\/\//.test(ghUser.avatar_url)
        ? { avatarUrl: String(ghUser.avatar_url).slice(0, 300) }
        : existing?.avatarUrl
          ? { avatarUrl: existing.avatarUrl }
          : {}),
      tokenHash,
      encryptedToken,
      allowedPrefix,
      disabled: false,
      ...(existing?.quotaMb !== undefined ? { quotaMb: existing.quotaMb } : {}),
      createdAt: existing?.createdAt || nowIso,
      lastActiveAt: nowIso,
    };

    const written = await env.BUCKET.put(
      memberStorageKey(memberId),
      JSON.stringify(nextRecord, null, 2),
      {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
        onlyIf: found ? { etagMatches: found.etag } : { etagDoesNotMatch: '*' },
      },
    );
    if (written) {
      record = nextRecord;
      rawToken = candidateToken;
      break;
    }
  }

  if (!record || !rawToken) {
    return redirectToUiError(url.origin, 'conflict', '账号状态刚刚发生变更，请重试登录', clearCookie);
  }

  // 安全设计：OAuth 仅完成网页登录；若携带 cli_code 则交回前端弹窗由用户显式点击「确认授权终端」，绝不静默批准
  const cliSuffix = payload.cliCode ? `&cli_code=${encodeURIComponent(payload.cliCode)}` : '';
  const frag = toBase64UrlJson({
    token: rawToken,
    username: record.username,
    name: record.displayName || record.username,
    url: url.origin,
  });

  return new Response(null, {
    status: 302,
    headers: {
      Location: `${url.origin}/#oauth=${frag}${cliSuffix}`,
      'Set-Cookie': clearCookie,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export async function handleListUsers(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
): Promise<Response> {
  const users = await listAllMemberRecords(env.BUCKET);

  const usageByPrefix = new Map<string, { count: number; bytes: number }>();
  if (users.length > 0) {
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const listed = await env.BUCKET.list({ prefix: 'u/', limit: 1000, cursor });
      for (const obj of listed.objects) {
        const parts = obj.key.split('/');
        if (parts.length < 3) continue;
        const pfx = `${parts[0]}/${parts[1]}/`;
        const cur = usageByPrefix.get(pfx) ?? { count: 0, bytes: 0 };
        cur.count++;
        cur.bytes += obj.size;
        usageByPrefix.set(pfx, cur);
      }
      if (!listed.truncated) break;
      cursor = listed.cursor;
    }
  }

  users.sort((a, b) => Date.parse(b.lastActiveAt || b.createdAt) - Date.parse(a.lastActiveAt || a.createdAt));

  return jsonResponse(request, {
    ok: true,
    configured: isGithubOAuthConfigured(env),
    githubLoginEnabled: policy.githubLoginEnabled,
    defaultQuotaMb: policy.memberQuotaMb,
    defaultMaxLinks: policy.memberMaxLinks,
    users: users.map((u) => publicMemberView(u, policy, usageByPrefix.get(u.allowedPrefix))),
  });
}

export async function handleCreateUser(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
): Promise<Response> {
  const vaultSecret = resolveVaultSecret(env);
  if (!vaultSecret) {
    return errorResponse(request, 503, 'Service is missing ADMIN_TOKEN / VAULT_KEY secret');
  }

  let body: { username?: string; displayName?: string; name?: string; quotaMb?: number | null };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return errorResponse(request, 400, 'Invalid JSON body');
  }

  const rawDisplay = (body.displayName || body.name || body.username || '').trim().slice(0, 48);
  const rawUser = (body.username || body.name || '').trim();
  if (!rawDisplay && !rawUser) {
    return errorResponse(request, 400, '请填写协作者名称或用户名');
  }

  const id = generateMemberId();
  const baseUsername = normalizeMemberUsername(rawUser, `u-${id.slice(2, 6)}`);
  const username = await claimUniqueUsername(env.BUCKET, baseUsername, id);
  const allowedPrefix = `u/${username}/`;

  let quotaMb: number | undefined;
  if (typeof body.quotaMb === 'number' && Number.isFinite(body.quotaMb)) {
    quotaMb = Math.max(0, Math.min(100_000, Math.floor(body.quotaMb)));
  }

  const rawToken = `cfbu_${id}.${randomToken('', 24)}`;
  const tokenHash = await sha256Hex(rawToken);
  const encryptedToken = await encryptVaultSecret(rawToken, vaultSecret);
  const nowIso = new Date().toISOString();

  const record: MemberRecord = {
    id,
    source: 'token',
    username,
    displayName: rawDisplay || username,
    tokenHash,
    encryptedToken,
    allowedPrefix,
    disabled: false,
    ...(quotaMb !== undefined ? { quotaMb } : {}),
    createdAt: nowIso,
    lastActiveAt: nowIso,
  };

  await env.BUCKET.put(memberStorageKey(id), JSON.stringify(record, null, 2), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });

  return jsonResponse(
    request,
    {
      ok: true,
      token: rawToken,
      user: publicMemberView(record, policy),
    },
    201,
  );
}

export async function handleGetUserSecret(
  request: Request,
  env: WorkerEnv,
  rawId: string,
): Promise<Response> {
  const id = rawId.trim();
  if (!MEMBER_ID_PATTERN.test(id)) return errorResponse(request, 400, 'Invalid user id');

  const user = await getMemberRecord(env.BUCKET, id);
  if (!user) return errorResponse(request, 404, 'User not found');

  const vaultSecret = resolveVaultSecret(env);
  const plaintext = await decryptVaultSecret(user.encryptedToken, vaultSecret);
  if (!plaintext) {
    return errorResponse(
      request,
      409,
      '无法解密该协作者的历史密钥（可能更换过 VAULT_KEY），请点击重置密钥生成新令牌',
      'secret_unavailable',
    );
  }

  return jsonResponse(request, {
    ok: true,
    id: user.id,
    username: user.username,
    displayName: user.displayName || user.username,
    allowedPrefix: user.allowedPrefix,
    token: plaintext,
  });
}

export async function handleRotateUserSecret(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  rawId: string,
): Promise<Response> {
  const id = rawId.trim();
  if (!MEMBER_ID_PATTERN.test(id)) return errorResponse(request, 400, 'Invalid user id');

  const vaultSecret = resolveVaultSecret(env);
  if (!vaultSecret) return errorResponse(request, 503, 'Service is missing VAULT_KEY / ADMIN_TOKEN');

  const user = await getMemberRecord(env.BUCKET, id);
  if (!user) return errorResponse(request, 404, 'User not found');

  const rawToken = `cfbu_${user.id}.${randomToken('', 24)}`;
  const next: MemberRecord = {
    ...user,
    tokenHash: await sha256Hex(rawToken),
    encryptedToken: await encryptVaultSecret(rawToken, vaultSecret),
    lastActiveAt: new Date().toISOString(),
  };

  await env.BUCKET.put(memberStorageKey(user.id), JSON.stringify(next, null, 2), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });

  return jsonResponse(request, {
    ok: true,
    token: rawToken,
    user: publicMemberView(next, policy),
  });
}

export async function handlePatchUser(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  rawId: string,
): Promise<Response> {
  const id = rawId.trim();
  if (!MEMBER_ID_PATTERN.test(id)) return errorResponse(request, 400, 'Invalid user id');

  const existing = await getMemberRecord(env.BUCKET, id);
  if (!existing) return errorResponse(request, 404, 'User not found');

  let body: { disabled?: boolean; displayName?: string; quotaMb?: number | null };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return errorResponse(request, 400, 'Invalid JSON body');
  }

  const next: MemberRecord = { ...existing };
  if (typeof body.disabled === 'boolean') {
    next.disabled = body.disabled;
  }
  if (typeof body.displayName === 'string' && body.displayName.trim()) {
    next.displayName = body.displayName.trim().slice(0, 64);
  }
  if (body.quotaMb === null) {
    delete next.quotaMb;
  } else if (typeof body.quotaMb === 'number' && Number.isFinite(body.quotaMb)) {
    next.quotaMb = Math.max(0, Math.min(100_000, Math.floor(body.quotaMb)));
  }

  await env.BUCKET.put(memberStorageKey(id), JSON.stringify(next, null, 2), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });

  return jsonResponse(request, { ok: true, user: publicMemberView(next, policy) });
}

export async function handleDeleteUser(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  rawId: string,
): Promise<Response> {
  const id = rawId.trim();
  if (!MEMBER_ID_PATTERN.test(id)) return errorResponse(request, 400, 'Invalid user id');

  const existing = await getMemberRecord(env.BUCKET, id);
  if (!existing) return errorResponse(request, 404, 'User not found');

  const url = new URL(request.url);
  const purgeFiles =
    url.searchParams.get('purgeFiles') === '1' || url.searchParams.get('purgeFiles') === 'true';

  let purgedFiles = 0;
  let hasMoreFiles = false;
  if (purgeFiles && existing.allowedPrefix) {
    const reqOrigin = url.origin;
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const listed = await env.BUCKET.list({
        prefix: existing.allowedPrefix,
        limit: 500,
        cursor,
      });
      const keys = listed.objects.map((o) => o.key);
      if (keys.length > 0) {
        await env.BUCKET.delete(keys);
        await Promise.all(
          keys.map(async (k) => {
            await purgeEdgeCache(reqOrigin, k);
            if (policy.publicBaseUrl && !policy.publicBaseUrl.startsWith(reqOrigin)) {
              await purgeEdgeCache(policy.publicBaseUrl, k);
            }
          }),
        );
        purgedFiles += keys.length;
      }
      if (!listed.truncated) {
        hasMoreFiles = false;
        break;
      }
      hasMoreFiles = true;
      cursor = listed.cursor;
    }
    invalidateStatsCache();
  }

  // 若一次请求尚未清完该目录全部文件，先停用账号并保留记录，方便管理员再次点击继续清空
  if (hasMoreFiles) {
    const disabledRecord: MemberRecord = { ...existing, disabled: true };
    await env.BUCKET.put(memberStorageKey(id), JSON.stringify(disabledRecord, null, 2), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
    });
    return jsonResponse(request, {
      ok: true,
      deleted: null,
      disabled: true,
      purgedFiles,
      hasMoreFiles: true,
      message: '已停用该协作者并清理首批文件，目录仍有剩余文件，请再次删除以完成清理',
    });
  }

  await env.BUCKET.delete(memberStorageKey(id));
  // 若该目录已空，释放目录占位锁；若保留文件，保留占位锁防止同名新用户继承旧文件
  if (!(await hasExistingObjectsUnderPrefix(env.BUCKET, existing.allowedPrefix))) {
    await env.BUCKET.delete(prefixClaimKey(existing.username.toLowerCase()));
  }

  return jsonResponse(request, {
    ok: true,
    deleted: existing.id,
    purgedFiles,
    hasMoreFiles: false,
  });
}
