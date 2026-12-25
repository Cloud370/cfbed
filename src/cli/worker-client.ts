import type {
  AuthActor,
  BucketStats,
  MemberSource,
  ObjectItem,
  ObjectVisibility,
  PolicyConfig,
  ShortLinkMode,
  ShortLinkRecord,
} from '../shared/types.js';
import { encodePathSegments } from '../shared/validation.js';
import { CliError } from './config.js';

export interface WorkerUploadResponse {
  ok: true;
  object: ObjectItem & { previewUrl?: string };
  shortUrl?: string;
  slug?: string;
}

export interface DecoratedLink extends ShortLinkRecord {
  shortUrl: string;
  targetUrl: string;
}

export interface CollaboratorView {
  id: string;
  source: MemberSource;
  username: string;
  displayName: string;
  githubId?: string;
  avatarUrl: string;
  allowedPrefix: string;
  group: string;
  disabled: boolean;
  quotaMb: number | null;
  effectiveQuotaMb: number;
  hasStoredSecret: boolean;
  createdAt: string;
  lastActiveAt: string;
  objectCount: number;
  totalBytes: number;
}

export interface CliAuthStartResponse {
  ok: true;
  code: string;
  secret: string;
  loginUrl: string;
  githubOAuth: boolean;
  expiresAt: string;
  ttlSeconds: number;
}

export type CliAuthPollResponse =
  | { ok: true; status: 'pending'; expiresAt: string }
  | {
      ok: true;
      status: 'approved';
      token: string;
      url: string;
      role: 'admin' | 'member';
      name: string;
      displayName: string;
    };

async function publicRequestJson<T>(
  endpoint: string,
  method: string,
  apiPath: string,
  opts?: {
    query?: Record<string, string | undefined>;
    body?: unknown;
  },
): Promise<T> {
  const baseUrl = endpoint.replace(/\/+$/, '');
  const url = new URL(`${baseUrl}${apiPath}`);
  if (opts?.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== '') url.searchParams.set(k, v);
    }
  }
  const headers: Record<string, string> = {};
  let bodyInit: BodyInit | undefined;
  if (opts?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    bodyInit = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body: bodyInit, redirect: 'error' });
  } catch (err) {
    throw new CliError(`Failed to reach ${baseUrl}: ${(err as Error).message}`, 3);
  }
  const text = await res.text();
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!res.ok || parsed?.ok !== true) {
    const msg =
      (parsed && typeof parsed.error === 'string' ? parsed.error : '') ||
      text.slice(0, 200) ||
      `HTTP ${res.status}`;
    const errCode =
      (parsed && typeof parsed.code === 'string' ? parsed.code : undefined) ||
      (res.status === 401 ? 'UNAUTHORIZED' : undefined);
    throw new CliError(`API error (${res.status}): ${msg}`, 3, {
      status: res.status,
      ...(errCode ? { code: errCode } : {}),
    });
  }
  return parsed as T;
}

export async function startCliAuth(endpoint: string, label?: string): Promise<CliAuthStartResponse> {
  return publicRequestJson(endpoint, 'POST', '/api/auth/cli/start', {
    body: label ? { label } : {},
  });
}

export async function pollCliAuth(
  endpoint: string,
  code: string,
  secret: string,
): Promise<CliAuthPollResponse> {
  return publicRequestJson(endpoint, 'POST', '/api/auth/cli/poll', {
    body: { code, secret },
  });
}

export class WorkerApiClient {
  private readonly baseUrl: string;

  constructor(
    endpoint: string,
    private readonly token: string,
  ) {
    this.baseUrl = endpoint.replace(/\/+$/, '');
  }

  private async requestJson<T>(
    method: string,
    apiPath: string,
    opts?: {
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      rawBody?: Uint8Array;
      contentType?: string;
      extraHeaders?: Record<string, string>;
    },
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${apiPath}`);
    if (opts?.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined && v !== '') {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      ...(opts?.extraHeaders ?? {}),
    };

    let bodyInit: BodyInit | undefined;
    if (opts?.rawBody) {
      headers['Content-Type'] = opts.contentType || 'application/octet-stream';
      bodyInit = Buffer.from(opts.rawBody);
    } else if (opts?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyInit = JSON.stringify(opts.body);
    }

    let res: Response;
    try {
      res = await fetch(url, { method, headers, body: bodyInit, redirect: 'error' });
    } catch (err) {
      throw new CliError(`Failed to reach ${this.baseUrl}: ${(err as Error).message}`, 3);
    }

    const text = await res.text();
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      parsed = undefined;
    }

    if (!res.ok || parsed?.ok !== true) {
      const msg =
        (parsed && typeof parsed.error === 'string' ? parsed.error : '') ||
        text.slice(0, 200) ||
        `HTTP ${res.status}`;
      const errCode =
        (parsed && typeof parsed.code === 'string' ? parsed.code : undefined) ||
        (res.status === 401 ? 'UNAUTHORIZED' : undefined);
      throw new CliError(`API error (${res.status}): ${msg}`, 3, {
        status: res.status,
        ...(errCode ? { code: errCode } : {}),
      });
    }

    return parsed as T;
  }

  async whoami(): Promise<{
    ok: true;
    actor: AuthActor;
    account: string;
    bucket: string;
    publicBaseUrl: string;
    shortLinkPrefix: string;
    defaultGroup: string;
  }> {
    return this.requestJson('GET', '/api/whoami');
  }

  async upload(params: {
    data: Uint8Array;
    filename: string;
    contentType: string;
    key?: string;
    group?: string;
    prefix?: string;
    flat?: boolean;
    visibility?: ObjectVisibility;
    shorten?: boolean;
    slug?: string;
  }): Promise<WorkerUploadResponse> {
    return this.requestJson('POST', '/api/upload', {
      rawBody: params.data,
      contentType: params.contentType,
      extraHeaders: { 'X-Filename': encodeURIComponent(params.filename) },
      query: {
        key: params.key,
        group: params.group,
        prefix: params.prefix,
        filename: params.filename,
        flat: params.flat ? '1' : undefined,
        visibility: params.visibility,
        shorten: params.shorten ? '1' : undefined,
        slug: params.slug,
      },
    });
  }

  async listObjects(opts: {
    group?: string;
    prefix?: string;
    q?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ ok: true; items: ObjectItem[]; nextCursor: string | null; count: number }> {
    return this.requestJson('GET', '/api/objects', { query: opts });
  }

  async getObject(key: string): Promise<{ ok: true; object: ObjectItem }> {
    return this.requestJson('GET', `/api/objects/${encodePathSegments(key)}`);
  }

  async patchObject(
    key: string,
    patch: {
      visibility?: ObjectVisibility;
      disabled?: boolean;
      moveToKey?: string;
      moveToGroup?: string;
    },
  ): Promise<{ ok: true; object: ObjectItem; movedFrom?: string }> {
    return this.requestJson('PATCH', `/api/objects/${encodePathSegments(key)}`, { body: patch });
  }

  async deleteObject(key: string): Promise<{ ok: true; deleted: string }> {
    return this.requestJson('DELETE', `/api/objects/${encodePathSegments(key)}`);
  }

  async batchDelete(keys: string[]): Promise<{ ok: true; deleted: string[]; count: number }> {
    return this.requestJson('POST', '/api/objects/batch-delete', { body: { keys } });
  }

  async signObject(
    key: string,
    ttl: string,
  ): Promise<{ ok: true; key: string; url: string; expiresAt: string; ttlSeconds: number }> {
    return this.requestJson('POST', '/api/sign', { body: { key, ttl } });
  }

  async getStats(fresh = false): Promise<{ ok: true; stats: BucketStats }> {
    return this.requestJson('GET', '/api/stats', {
      query: fresh ? { fresh: '1' } : undefined,
    });
  }

  async getPolicy(): Promise<{ ok: true; policy: PolicyConfig }> {
    return this.requestJson('GET', '/api/policy');
  }

  async updatePolicy(patch: Partial<PolicyConfig>): Promise<{ ok: true; policy: PolicyConfig }> {
    return this.requestJson('PUT', '/api/policy', { body: patch });
  }

  async listLinks(q?: string): Promise<{ ok: true; items: DecoratedLink[]; count: number; maxLinks?: number }> {
    return this.requestJson('GET', '/api/links', { query: q ? { q } : undefined });
  }

  async createLink(input: {
    target: string;
    slug?: string;
    mode?: ShortLinkMode;
    statusCode?: 301 | 302 | 307 | 308;
    ttl?: string;
    note?: string;
  }): Promise<{ ok: true; link: DecoratedLink }> {
    return this.requestJson('POST', '/api/links', { body: input });
  }

  async getLink(slug: string): Promise<{ ok: true; link: DecoratedLink }> {
    return this.requestJson('GET', `/api/links/${encodeURIComponent(slug)}`);
  }

  async updateLink(
    slug: string,
    patch: {
      target?: string;
      mode?: ShortLinkMode;
      ttl?: string | null;
      disabled?: boolean;
      note?: string;
    },
  ): Promise<{ ok: true; link: DecoratedLink }> {
    return this.requestJson('PATCH', `/api/links/${encodeURIComponent(slug)}`, { body: patch });
  }

  async deleteLink(slug: string): Promise<{ ok: true; deleted: string }> {
    return this.requestJson('DELETE', `/api/links/${encodeURIComponent(slug)}`);
  }

  async listUsers(): Promise<{
    ok: true;
    configured: boolean;
    githubLoginEnabled: boolean;
    defaultQuotaMb: number;
    defaultMaxLinks: number;
    users: CollaboratorView[];
  }> {
    return this.requestJson('GET', '/api/users');
  }

  async createUser(input: {
    displayName: string;
    username?: string;
    quotaMb?: number;
  }): Promise<{ ok: true; token: string; user: CollaboratorView }> {
    return this.requestJson('POST', '/api/users', { body: input });
  }

  async getUserSecret(id: string): Promise<{
    ok: true;
    id: string;
    username: string;
    displayName: string;
    allowedPrefix: string;
    token: string;
  }> {
    return this.requestJson('GET', `/api/users/${encodeURIComponent(id)}/secret`);
  }

  async rotateUserSecret(id: string): Promise<{ ok: true; token: string; user: CollaboratorView }> {
    return this.requestJson('POST', `/api/users/${encodeURIComponent(id)}/rotate`);
  }

  async updateUser(
    id: string,
    patch: { disabled?: boolean; displayName?: string; quotaMb?: number | null },
  ): Promise<{ ok: true; user: CollaboratorView }> {
    return this.requestJson('PATCH', `/api/users/${encodeURIComponent(id)}`, { body: patch });
  }

  async deleteUser(id: string, purgeFiles = false): Promise<{ ok: true; deleted: string; purgedFiles: number }> {
    return this.requestJson('DELETE', `/api/users/${encodeURIComponent(id)}`, {
      query: purgeFiles ? { purgeFiles: '1' } : undefined,
    });
  }
}
