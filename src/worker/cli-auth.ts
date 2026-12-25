import { CLI_AUTH_PREFIX, CLI_AUTH_TTL_SEC } from '../shared/constants.js';
import {
  decryptVaultSecret,
  encryptVaultSecret,
  randomToken,
  sha256Hex,
  timingSafeEqualStr,
} from '../shared/signing.js';
import type { AuthActor, PolicyConfig } from '../shared/types.js';
import { extractBearerToken } from './auth.js';
import {
  errorResponse,
  isGithubOAuthConfigured,
  jsonResponse,
  resolvePublicBaseUrl,
  resolveVaultSecret,
  type WorkerEnv,
} from './env.js';

interface CliAuthApprovedPayload {
  token: string;
  url: string;
  role: 'admin' | 'member';
  name: string;
  displayName: string;
}

interface CliAuthTicket {
  status: 'pending' | 'approved' | 'consumed';
  pollHash: string;
  label?: string;
  createdAt: string;
  expiresAt: string;
  /** 审批后使用 VAULT_KEY 加密暂存，CLI 原子认领后立即焚毁 */
  encryptedPayload?: string;
}

const CODE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

async function cliTicketKey(code: string): Promise<string> {
  return `${CLI_AUTH_PREFIX}${await sha256Hex(code)}.json`;
}

async function readTicketWithEtag(
  bucket: R2Bucket,
  key: string,
): Promise<{ ticket: CliAuthTicket; etag: string } | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  try {
    const ticket = (await obj.json()) as CliAuthTicket;
    return { ticket, etag: obj.etag };
  } catch {
    return null;
  }
}

/**
 * 顺手清理已过期的孤立终端授权票据，避免长期废弃票据堆积在 R2。
 */
async function sweepExpiredTickets(bucket: R2Bucket): Promise<void> {
  try {
    const listed = await bucket.list({ prefix: CLI_AUTH_PREFIX, limit: 50 });
    const cutoff = Date.now() - (CLI_AUTH_TTL_SEC + 120) * 1000;
    const staleKeys = listed.objects
      .filter((o) => o.uploaded.getTime() < cutoff)
      .slice(0, 20)
      .map((o) => o.key);
    if (staleKeys.length > 0) {
      await bucket.delete(staleKeys);
    }
  } catch {
    // 清理失败不影响主流程
  }
}

/**
 * POST /api/auth/cli/start
 * 跨网络终端登录起点（完全不依赖 127.0.0.1，支持本机、SSH/VPS、容器与 AI 非阻塞两步模式）。
 */
export async function handleCliAuthStart(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (!env.ADMIN_TOKEN?.trim()) {
    return errorResponse(request, 503, 'Service is missing ADMIN_TOKEN secret');
  }

  let label = '';
  const ct = request.headers.get('Content-Type') || '';
  if (ct.includes('application/json')) {
    try {
      const body = (await request.json()) as { label?: string };
      if (typeof body?.label === 'string') {
        label = body.label.trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 48);
      }
    } catch {
      // 忽略空 body 或非 JSON body
    }
  }

  const code = randomToken('', 12); // 96-bit 一次性授权码
  const secret = randomToken('', 24); // 192-bit 轮询凭据（仅保留在发起登录的终端）
  const pollHash = await sha256Hex(secret);
  const now = Date.now();
  const expiresAt = new Date(now + CLI_AUTH_TTL_SEC * 1000).toISOString();

  const ticket: CliAuthTicket = {
    status: 'pending',
    pollHash,
    ...(label ? { label } : {}),
    createdAt: new Date(now).toISOString(),
    expiresAt,
  };

  const key = await cliTicketKey(code);
  await env.BUCKET.put(key, JSON.stringify(ticket), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });

  const sweep = sweepExpiredTickets(env.BUCKET);
  if (ctx) ctx.waitUntil(sweep);
  else await sweep;

  const reqOrigin = new URL(request.url).origin;
  const githubOAuth = isGithubOAuthConfigured(env) && policy.githubLoginEnabled;
  // 统一指向网页端确认页（含 GitHub 登录入口），确保必须经用户显式点击确认按钮才批准终端
  const loginUrl = `${reqOrigin}/#cli_code=${encodeURIComponent(code)}`;

  return jsonResponse(
    request,
    {
      ok: true,
      code,
      secret,
      loginUrl,
      githubOAuth,
      expiresAt,
      ttlSeconds: CLI_AUTH_TTL_SEC,
    },
    201,
  );
}

/**
 * POST /api/auth/cli/approve
 * 已登录网页（管理员或协作者）显式点击确认后批准待处理 CLI 票据（基于 R2 ETag 条件写入防并发重放）。
 */
export async function handleCliAuthApprove(
  request: Request,
  env: WorkerEnv,
  policy: PolicyConfig,
  actor: AuthActor,
): Promise<Response> {
  const rawToken = extractBearerToken(request);
  if (!rawToken) {
    return errorResponse(request, 401, 'Missing Authorization Bearer token');
  }
  const vaultSecret = resolveVaultSecret(env);
  if (!vaultSecret) {
    return errorResponse(request, 503, 'Service is missing master secret');
  }

  let body: { code?: string };
  try {
    body = (await request.json()) as { code?: string };
  } catch {
    return errorResponse(request, 400, 'Invalid JSON body');
  }

  const code = String(body.code || '').trim();
  if (!CODE_PATTERN.test(code)) {
    return errorResponse(request, 400, '无效的终端授权码', 'invalid_code');
  }

  const key = await cliTicketKey(code);
  const found = await readTicketWithEtag(env.BUCKET, key);
  if (!found) {
    return errorResponse(request, 404, '授权码不存在或已被使用', 'not_found');
  }
  const { ticket, etag } = found;
  if (Date.parse(ticket.expiresAt) < Date.now()) {
    await env.BUCKET.delete(key);
    return errorResponse(request, 410, '授权码已过期，请在终端重新发起登录', 'expired');
  }
  if (ticket.status !== 'pending') {
    return errorResponse(request, 409, '该授权码已被批准或已消费，请勿重复操作', 'already_approved');
  }

  const payload: CliAuthApprovedPayload = {
    token: rawToken,
    url: resolvePublicBaseUrl(request, env, policy),
    role: actor.role,
    name: actor.name,
    displayName: actor.displayName || actor.name,
  };
  const encryptedPayload = await encryptVaultSecret(JSON.stringify(payload), vaultSecret);
  const cappedExp = Math.min(Date.parse(ticket.expiresAt), Date.now() + 120_000);
  const next: CliAuthTicket = {
    ...ticket,
    status: 'approved',
    expiresAt: new Date(cappedExp).toISOString(),
    encryptedPayload,
  };

  // 使用 R2 条件写入确保同一票据只允许被批准一次
  const written = await env.BUCKET.put(key, JSON.stringify(next), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    onlyIf: { etagMatches: etag },
  });
  if (!written) {
    return errorResponse(request, 409, '该授权码已被并发批准，请勿重复操作', 'already_approved');
  }

  return jsonResponse(request, { ok: true, approved: true });
}

/**
 * POST /api/auth/cli/poll
 * 终端通过请求体提交 `{ code, secret }` 轮询授权结果（不将 secret 暴露在 URL 查询串）。
 * 批准后使用 R2 ETag 条件写入原子认领消费权并立即删除票据，严格保证最多消费一次。
 */
export async function handleCliAuthPoll(
  request: Request,
  env: WorkerEnv,
): Promise<Response> {
  let code = '';
  let secret = '';
  if (request.method === 'POST') {
    try {
      const body = (await request.json()) as { code?: string; secret?: string };
      code = String(body.code || '').trim();
      secret = String(body.secret || '').trim();
    } catch {
      return errorResponse(request, 400, 'Invalid JSON body', 'invalid_params');
    }
  } else {
    return errorResponse(request, 405, 'Use POST with JSON body { code, secret }');
  }

  if (!CODE_PATTERN.test(code) || !SECRET_PATTERN.test(secret)) {
    return errorResponse(request, 400, 'Missing or malformed code / secret', 'invalid_params');
  }

  const key = await cliTicketKey(code);
  const found = await readTicketWithEtag(env.BUCKET, key);
  if (!found || found.ticket.status === 'consumed') {
    return errorResponse(request, 404, 'Authorization session not found or already consumed', 'not_found');
  }
  const { ticket, etag } = found;

  const secretHash = await sha256Hex(secret);
  if (!(await timingSafeEqualStr(secretHash, ticket.pollHash))) {
    return errorResponse(request, 403, 'Invalid poll secret', 'invalid_secret');
  }

  if (Date.parse(ticket.expiresAt) < Date.now()) {
    await env.BUCKET.delete(key);
    return errorResponse(request, 410, 'Authorization session expired', 'expired');
  }

  if (ticket.status !== 'approved' || !ticket.encryptedPayload) {
    return jsonResponse(request, {
      ok: true,
      status: 'pending',
      expiresAt: ticket.expiresAt,
    });
  }

  // 原子条件认领消费权：并发轮询中仅第一个成功 CAS 的请求能取走凭据
  const claimed = await env.BUCKET.put(
    key,
    JSON.stringify({ status: 'consumed', pollHash: ticket.pollHash, createdAt: ticket.createdAt, expiresAt: ticket.expiresAt }),
    {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
      onlyIf: { etagMatches: etag },
    },
  );
  if (!claimed) {
    return errorResponse(request, 404, 'Authorization session already consumed', 'already_consumed');
  }

  // 立即清理票据对象
  await env.BUCKET.delete(key);

  const vaultSecret = resolveVaultSecret(env);
  const plain = await decryptVaultSecret(ticket.encryptedPayload, vaultSecret);
  if (!plain) {
    return errorResponse(request, 500, 'Failed to decrypt approved session', 'decrypt_failed');
  }

  let payload: CliAuthApprovedPayload;
  try {
    payload = JSON.parse(plain) as CliAuthApprovedPayload;
  } catch {
    return errorResponse(request, 500, 'Corrupted approved session payload', 'corrupted');
  }

  return jsonResponse(request, {
    ok: true,
    status: 'approved',
    token: payload.token,
    url: payload.url,
    role: payload.role,
    name: payload.name,
    displayName: payload.displayName,
  });
}
