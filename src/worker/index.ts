import { SERVICE_NAME, SERVICE_VERSION } from '../shared/constants.js';
import type { PolicyConfig } from '../shared/types.js';
import { sanitizePolicyPatch } from '../shared/validation.js';
import { authenticateRequest } from './auth.js';
import {
  handleCliAuthApprove,
  handleCliAuthPoll,
  handleCliAuthStart,
} from './cli-auth.js';
import {
  apiCorsHeaders,
  errorResponse,
  isGithubOAuthConfigured,
  jsonResponse,
  resolvePublicBaseUrl,
  type WorkerEnv,
} from './env.js';
import {
  handleCreateLink,
  handleDeleteLink,
  handleGetLink,
  handleListLinks,
  handlePatchLink,
  handleResolveShortLink,
} from './links.js';
import {
  handleBatchDelete,
  handleDeleteObject,
  handleGetObjectMeta,
  handleListObjects,
  handlePatchObject,
  handleServeObject,
  handleSignObject,
  handleUpload,
} from './objects.js';
import { loadPolicy, savePolicy } from './policy.js';
import { computeBucketStats, invalidateMediaCache } from './stats.js';
import {
  handleCreateUser,
  handleDeleteUser,
  handleGetUserSecret,
  handleGithubOAuthCallback,
  handleGithubOAuthStart,
  handleListUsers,
  handlePatchUser,
  handleRotateUserSecret,
} from './users.js';

function publicPolicyView(policy: PolicyConfig) {
  return {
    version: policy.version,
    publicAccess: policy.publicAccess,
    allowedReferers: policy.allowedReferers,
    allowEmptyReferer: policy.allowEmptyReferer,
    privatePrefixes: policy.privatePrefixes,
    cacheMaxAge: policy.cacheMaxAge,
    defaultGroup: policy.defaultGroup,
    publicBaseUrl: policy.publicBaseUrl,
    shortLinkPrefix: policy.shortLinkPrefix,
    githubLoginEnabled: policy.githubLoginEnabled,
    memberQuotaMb: policy.memberQuotaMb,
    memberMaxLinks: policy.memberMaxLinks,
    updatedAt: policy.updatedAt,
  };
}

function decodePathParam(raw: string): string {
  return raw
    .split('/')
    .map((seg) => decodeURIComponent(seg))
    .join('/');
}

async function handleApi(
  request: Request,
  env: WorkerEnv,
  url: URL,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: apiCorsHeaders(request) });
  }

  const pathname = url.pathname;

  if (pathname === '/api/health' && request.method === 'GET') {
    const githubConfigured = isGithubOAuthConfigured(env);
    const githubOAuth = githubConfigured ? (await loadPolicy(env.BUCKET)).githubLoginEnabled : false;
    return jsonResponse(request, {
      ok: true,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      account: env.ACCOUNT_NAME || 'default',
      configured: Boolean(env.ADMIN_TOKEN?.trim()),
      githubOAuthConfigured: githubConfigured,
      githubOAuth,
      timestamp: new Date().toISOString(),
    });
  }

  // 不依赖策略的高频公开轮询路由，直接跳过 loadPolicy 省去 1 次 R2 读取
  if (pathname === '/api/auth/cli/poll' && request.method === 'POST') {
    return handleCliAuthPoll(request, env);
  }

  const policy = await loadPolicy(env.BUCKET);

  // 公开认证路由：GitHub OAuth 与跨网络终端 Device Login（start）
  if (pathname === '/api/auth/github/start' && request.method === 'GET') {
    return handleGithubOAuthStart(request, env, policy);
  }
  if (pathname === '/api/auth/github/callback' && request.method === 'GET') {
    return handleGithubOAuthCallback(request, env, policy);
  }
  if (pathname === '/api/auth/cli/start' && request.method === 'POST') {
    return handleCliAuthStart(request, env, policy, ctx);
  }

  const auth = await authenticateRequest(request, env, policy);
  if (!auth.ok) {
    return errorResponse(request, auth.status, auth.error);
  }
  const actor = auth.actor;

  // 已登录用户一键授权跨网络 CLI 登录
  if (pathname === '/api/auth/cli/approve' && request.method === 'POST') {
    return handleCliAuthApprove(request, env, policy, actor);
  }

  // 当前身份与站点摘要
  if (pathname === '/api/whoami' && request.method === 'GET') {
    return jsonResponse(request, {
      ok: true,
      actor,
      account: env.ACCOUNT_NAME || 'default',
      bucket: env.R2_BUCKET_NAME || 'r2',
      publicBaseUrl: resolvePublicBaseUrl(request, env, policy),
      shortLinkPrefix: policy.shortLinkPrefix,
      defaultGroup: policy.defaultGroup,
    });
  }

  // 上传
  if (pathname === '/api/upload' && (request.method === 'POST' || request.method === 'PUT')) {
    return handleUpload(request, env, policy, actor);
  }

  // 对象列表与批量删除
  if (pathname === '/api/objects' && request.method === 'GET') {
    return handleListObjects(request, env, policy, actor);
  }
  if (pathname === '/api/objects/batch-delete' && request.method === 'POST') {
    return handleBatchDelete(request, env, policy, actor);
  }

  // 单个对象详情 / 修改 / 删除
  if (pathname.startsWith('/api/objects/')) {
    let key: string;
    try {
      key = decodePathParam(pathname.slice('/api/objects/'.length));
    } catch {
      return errorResponse(request, 400, 'Malformed URL-encoded key');
    }
    if (request.method === 'GET') {
      return handleGetObjectMeta(request, env, policy, actor, key);
    }
    if (request.method === 'PATCH') {
      return handlePatchObject(request, env, policy, actor, key);
    }
    if (request.method === 'DELETE') {
      return handleDeleteObject(request, env, policy, actor, key);
    }
    return errorResponse(request, 405, 'Method not allowed');
  }

  // 临时外链签名
  if (pathname === '/api/sign' && request.method === 'POST') {
    return handleSignObject(request, env, policy, actor);
  }

  // 统计（容量 xxG / 10G 或协作者个人限额 + 分组汇总）
  if (pathname === '/api/stats' && request.method === 'GET') {
    const force = url.searchParams.get('fresh') === '1';
    const stats = await computeBucketStats(env, policy, actor, force);
    return jsonResponse(request, { ok: true, stats });
  }

  // 短链 CRUD
  if (pathname === '/api/links') {
    if (request.method === 'GET') return handleListLinks(request, env, policy, actor);
    if (request.method === 'POST') return handleCreateLink(request, env, policy, actor);
    return errorResponse(request, 405, 'Method not allowed');
  }
  if (pathname.startsWith('/api/links/')) {
    let slug: string;
    try {
      slug = decodeURIComponent(pathname.slice('/api/links/'.length));
    } catch {
      return errorResponse(request, 400, 'Malformed URL-encoded slug');
    }
    if (request.method === 'GET') return handleGetLink(request, env, policy, actor, slug);
    if (request.method === 'PATCH') return handlePatchLink(request, env, policy, actor, slug);
    if (request.method === 'DELETE') return handleDeleteLink(request, env, policy, actor, slug);
    return errorResponse(request, 405, 'Method not allowed');
  }

  // 外链控制与站点策略（仅管理员）
  if (pathname === '/api/policy') {
    if (actor.role !== 'admin') {
      return errorResponse(request, 403, 'Only admin token can manage policy');
    }
    if (request.method === 'GET') {
      return jsonResponse(request, { ok: true, policy: publicPolicyView(policy) });
    }
    if (request.method === 'PUT' || request.method === 'PATCH') {
      let patch: Partial<PolicyConfig>;
      try {
        patch = (await request.json()) as Partial<PolicyConfig>;
      } catch {
        return errorResponse(request, 400, 'Invalid JSON body');
      }
      try {
        const latest = await loadPolicy(env.BUCKET, true);
        const updated = sanitizePolicyPatch(latest, patch);
        await savePolicy(env.BUCKET, updated);
        invalidateMediaCache();
        return jsonResponse(request, { ok: true, policy: publicPolicyView(updated) });
      } catch (err) {
        return errorResponse(request, 400, (err as Error).message);
      }
    }
    return errorResponse(request, 405, 'Method not allowed');
  }

  // 统一协作者管理（手动密钥用户 + GitHub 登录用户，仅管理员）
  if (pathname === '/api/users') {
    if (actor.role !== 'admin') {
      return errorResponse(request, 403, 'Only admin token can manage collaborators');
    }
    if (request.method === 'GET') return handleListUsers(request, env, policy);
    if (request.method === 'POST') return handleCreateUser(request, env, policy);
    return errorResponse(request, 405, 'Method not allowed');
  }

  if (pathname.startsWith('/api/users/')) {
    if (actor.role !== 'admin') {
      return errorResponse(request, 403, 'Only admin token can manage collaborators');
    }
    const rest = pathname.slice('/api/users/'.length);
    const parts = rest.split('/');
    let id: string;
    try {
      id = decodeURIComponent(parts[0] || '');
    } catch {
      return errorResponse(request, 400, 'Malformed URL-encoded user id');
    }
    if (parts.length === 2 && parts[1] === 'secret' && request.method === 'GET') {
      return handleGetUserSecret(request, env, id);
    }
    if (parts.length === 2 && parts[1] === 'rotate' && request.method === 'POST') {
      return handleRotateUserSecret(request, env, policy, id);
    }
    if (parts.length === 1) {
      if (request.method === 'PATCH') return handlePatchUser(request, env, policy, id);
      if (request.method === 'DELETE') return handleDeleteUser(request, env, policy, id);
    }
    return errorResponse(request, 405, 'Method not allowed');
  }

  return errorResponse(request, 404, `Unknown API endpoint: ${pathname}`);
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // 1. 原生 HTTP API
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      return handleApi(request, env, url, ctx);
    }

    // 2. 兼容 /admin 入口跳转到根路径静态管理页
    if (pathname === '/admin' || pathname === '/admin/') {
      return Response.redirect(new URL('/', url.origin).toString(), 302);
    }

    // 3. 默认保留短链路径 /s/<slug>（外部 URL 短链直接跳转免读策略，仅图片短链延后加载策略）
    if (pathname.startsWith('/s/') && pathname.length > 3) {
      let slug: string;
      try {
        slug = decodeURIComponent(pathname.slice(3));
      } catch {
        return new Response('Bad Request', { status: 400 });
      }
      return handleResolveShortLink(request, env, ctx, slug);
    }

    // 4. 自定义短链前缀（如策略配置了非 /s/ 前缀）
    const policy = await loadPolicy(env.BUCKET);
    const shortPrefix = policy.shortLinkPrefix || '/s/';
    if (shortPrefix !== '/s/' && pathname.startsWith(shortPrefix) && pathname.length > shortPrefix.length) {
      let slug: string;
      try {
        slug = decodeURIComponent(pathname.slice(shortPrefix.length));
      } catch {
        return new Response('Bad Request', { status: 400 });
      }
      return handleResolveShortLink(request, env, ctx, slug, policy);
    }

    // 5. 若在测试或无静态资产优先拦截环境下访问根路径，回退到 ASSETS（线上由 Cloudflare Static Assets 免费直出，0 Worker 消耗）
    if (pathname === '/' || pathname === '/index.html' || pathname === '/api.md' || pathname.startsWith('/_ui/')) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response('Not Found', { status: 404 });
    }

    // 6. 图片/文件外链分发（GET / HEAD /<key>）
    let key: string;
    try {
      key = decodePathParam(pathname.slice(1));
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    return handleServeObject(request, env, ctx, key, policy);
  },
};
