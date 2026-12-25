import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLICY_KEY } from '../src/shared/constants.js';
import { deriveSigningSecret, signObjectPath } from '../src/shared/signing.js';
import type { WorkerEnv } from '../src/worker/env.js';
import worker from '../src/worker/index.js';
import { invalidatePolicyCache } from '../src/worker/policy.js';
import { invalidateMediaCache } from '../src/worker/stats.js';

interface StoredEntry {
  key: string;
  data: Uint8Array;
  etag: string;
  uploaded: Date;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
}

class FakeR2Bucket {
  public readonly store = new Map<string, StoredEntry>();
  private seq = 1;

  private makeMetaObj(entry: StoredEntry): R2Object {
    return {
      key: entry.key,
      version: '1',
      size: entry.data.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      uploaded: entry.uploaded,
      httpMetadata: entry.httpMetadata ?? {},
      customMetadata: entry.customMetadata ?? {},
      checksums: {} as R2Checksums,
      storageClass: 'Standard',
      writeHttpMetadata() {},
    } as unknown as R2Object;
  }

  private makeObj(entry: StoredEntry, slice?: Uint8Array): R2ObjectBody {
    const bytes = slice ?? entry.data;
    return {
      ...this.makeMetaObj(entry),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      bodyUsed: false,
      async arrayBuffer() {
        return bytes.slice().buffer;
      },
      async text() {
        return new TextDecoder().decode(bytes);
      },
      async json<T>() {
        return JSON.parse(new TextDecoder().decode(bytes)) as T;
      },
      async blob() {
        return new Blob([bytes.slice()]);
      },
      async bytes() {
        return bytes.slice();
      },
    } as unknown as R2ObjectBody;
  }

  public getCalls = 0;
  public headCalls = 0;
  public putCalls = 0;
  public listCalls = 0;
  public readonly getKeys: string[] = [];

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Promise<R2Object | null> {
    this.putCalls++;
    const existing = this.store.get(key);
    const onlyIf = options?.onlyIf as { etagMatches?: string; etagDoesNotMatch?: string } | undefined;
    if (onlyIf) {
      if (onlyIf.etagDoesNotMatch === '*' && existing) {
        return null;
      }
      if (onlyIf.etagMatches && (!existing || existing.etag !== onlyIf.etagMatches)) {
        return null;
      }
    }
    let bytes: Uint8Array;
    if (value === null) {
      bytes = new Uint8Array(0);
    } else if (typeof value === 'string') {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    } else if (value instanceof Blob) {
      bytes = new Uint8Array(await value.arrayBuffer());
    } else {
      const reader = value.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        chunks.push(u8);
        total += u8.byteLength;
      }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        bytes.set(c, offset);
        offset += c.byteLength;
      }
    }

    const entry: StoredEntry = {
      key,
      data: bytes,
      etag: `etag-${this.seq++}`,
      uploaded: new Date(Date.now() + this.seq * 10),
      httpMetadata: (options?.httpMetadata as R2HTTPMetadata) ?? {},
      customMetadata: options?.customMetadata ? { ...options.customMetadata } : {},
    };
    this.store.set(key, entry);
    return this.makeObj(entry);
  }

  async head(key: string): Promise<R2Object | null> {
    this.headCalls++;
    const entry = this.store.get(key);
    return entry ? this.makeObj(entry) : null;
  }

  async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
    this.getCalls++;
    this.getKeys.push(key);
    const entry = this.store.get(key);
    if (!entry) return null;
    const onlyIf = options?.onlyIf as { etagMatches?: string; etagDoesNotMatch?: string } | undefined;
    if (onlyIf) {
      if (onlyIf.etagMatches && entry.etag !== onlyIf.etagMatches) {
        return this.makeMetaObj(entry) as unknown as R2ObjectBody;
      }
      if (
        onlyIf.etagDoesNotMatch &&
        (onlyIf.etagDoesNotMatch === '*' || entry.etag === onlyIf.etagDoesNotMatch)
      ) {
        return this.makeMetaObj(entry) as unknown as R2ObjectBody;
      }
    }
    const range = options?.range as { offset?: number; length?: number } | undefined;
    if (range && typeof range.offset === 'number' && typeof range.length === 'number') {
      const slice = entry.data.slice(range.offset, range.offset + range.length);
      return this.makeObj(entry, slice);
    }
    return this.makeObj(entry);
  }

  async delete(keys: string | string[]): Promise<void> {
    const arr = Array.isArray(keys) ? keys : [keys];
    for (const k of arr) this.store.delete(k);
  }

  async list(options?: R2ListOptions): Promise<R2Objects> {
    this.listCalls++;
    const prefix = options?.prefix ?? '';
    const limit = options?.limit ?? 1000;
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort();
    const startIdx = options?.cursor ? Number(options.cursor) : 0;
    const sliceKeys = keys.slice(startIdx, startIdx + limit);
    const truncated = startIdx + limit < keys.length;
    return {
      objects: sliceKeys.map((k) => this.makeObj(this.store.get(k)!)),
      truncated,
      cursor: truncated ? String(startIdx + limit) : undefined,
      delimitedPrefixes: [],
    } as unknown as R2Objects;
  }
}

describe('worker end-to-end', () => {
  const ADMIN_TOKEN = 'CustomPass2026!';
  const VAULT_KEY = 'cfbv_independent_vault_master_secret_key';
  let bucket: FakeR2Bucket;
  let env: WorkerEnv;
  const origFetch = globalThis.fetch;

  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://img.example.com${path}`, init), env);

  const authHeaders = (token = env.ADMIN_TOKEN || ADMIN_TOKEN) => ({
    Authorization: `Bearer ${token}`,
  });

  beforeEach(() => {
    bucket = new FakeR2Bucket();
    env = {
      BUCKET: bucket as unknown as R2Bucket,
      ADMIN_TOKEN,
      VAULT_KEY,
      ACCOUNT_NAME: 'cloud',
      R2_BUCKET_NAME: 'cfbed-media',
    };
    invalidatePolicyCache();
    invalidateMediaCache();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
    if ('caches' in globalThis) {
      delete (globalThis as { caches?: unknown }).caches;
    }
  });

  it('uploads MP4 and GIF, serves MP4 with Range 206, and sandboxes SVG', async () => {
    const mp4Bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const upRes = await call('/api/upload?group=pr&filename=demo.mp4&flat=1', {
      method: 'POST',
      headers: {
        ...authHeaders(),
        'Content-Type': 'video/mp4',
        'Content-Length': String(mp4Bytes.byteLength),
      },
      body: mp4Bytes,
    });
    expect(upRes.status).toBe(201);
    const upJson = (await upRes.json()) as { object: { key: string; group: string; contentType: string } };
    expect(upJson.object.group).toBe('pr');
    expect(upJson.object.contentType).toBe('video/mp4');

    const rangeRes = await call(`/${upJson.object.key}`, {
      headers: { Range: 'bytes=2-5' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('Content-Range')).toBe('bytes 2-5/10');
    expect(rangeRes.headers.get('Accept-Ranges')).toBe('bytes');
    const slice = new Uint8Array(await rangeRes.arrayBuffer());
    expect([...slice]).toEqual([2, 3, 4, 5]);

    const svgUp = await call('/api/upload?key=blog/icon.svg', {
      method: 'POST',
      headers: {
        ...authHeaders(),
        'Content-Type': 'image/svg+xml',
      },
      body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    });
    expect(svgUp.status).toBe(201);
    const svgGet = await call('/blog/icon.svg');
    expect(svgGet.status).toBe(200);
    expect(svgGet.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(svgGet.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('enforces Referer whitelist, private prefix, object disable, and VAULT_KEY-derived signed URLs', async () => {
    await call('/api/upload?key=blog/cover.webp', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'image/webp' },
      body: 'webp-data',
    });
    await call('/api/upload?key=private/secret.png', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'image/png' },
      body: 'secret-png',
    });

    const polRes = await call('/api/policy', {
      method: 'PUT',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowedReferers: ['blog.example.com', '*.docs.dev'],
        allowEmptyReferer: false,
      }),
    });
    expect(polRes.status).toBe(200);

    expect((await call('/blog/cover.webp')).status).toBe(403);
    expect((await call('/blog/cover.webp', { headers: { Referer: 'https://evil.org/x' } })).status).toBe(403);
    expect((await call('/blog/cover.webp', { headers: { Referer: 'https://blog.example.com/post' } })).status).toBe(200);
    expect((await call('/blog/cover.webp', { headers: { Referer: 'https://a.docs.dev/1' } })).status).toBe(200);
    expect((await call('/blog/cover.webp', { headers: { Referer: 'https://img.example.com/' } })).status).toBe(200);

    expect((await call('/private/secret.png')).status).toBe(403);
    const derivedSecret = await deriveSigningSecret(VAULT_KEY);
    const exp = Math.floor(Date.now() / 1000) + 600;
    const sig = await signObjectPath('private/secret.png', exp, derivedSecret);
    const signedRes = await call(`/private/secret.png?exp=${exp}&sig=${encodeURIComponent(sig)}`);
    expect(signedRes.status).toBe(200);
    expect(await signedRes.text()).toBe('secret-png');

    // 旋转管理员密码后，历史签名外链依然有效（独立 VAULT_KEY）
    env.ADMIN_TOKEN = 'RotatedPassword2027!';
    const afterRotateRes = await call(`/private/secret.png?exp=${exp}&sig=${encodeURIComponent(sig)}`);
    expect(afterRotateRes.status).toBe(200);

    const disableRes = await call('/api/objects/blog/cover.webp', {
      method: 'PATCH',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabled: true }),
    });
    expect(disableRes.status).toBe(200);
    expect((await call('/blog/cover.webp', { headers: { Referer: 'https://blog.example.com/' } })).status).toBe(403);

    const moveRes = await call('/api/objects/blog/cover.webp', {
      method: 'PATCH',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabled: false, moveToGroup: 'archive' }),
    });
    expect(moveRes.status).toBe(200);
    const moved = (await moveRes.json()) as { object: { key: string; group: string } };
    expect(moved.object.key).toBe('archive/cover.webp');
    expect(moved.object.group).toBe('archive');
    expect((await call('/blog/cover.webp', { headers: { Referer: 'https://blog.example.com/' } })).status).toBe(404);
    expect((await call('/archive/cover.webp', { headers: { Referer: 'https://blog.example.com/' } })).status).toBe(200);
  });

  it('manages unified collaborators, decrypts secrets across ADMIN_TOKEN rotation, and enforces soft quotas', async () => {
    // 管理员创建协作者（1 MB 软空间限额，短链上限 1 条）
    await call('/api/policy', {
      method: 'PUT',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberQuotaMb: 1, memberMaxLinks: 1 }),
    });

    const createRes = await call('/api/users', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Alice', username: 'alice' }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { token: string; user: { id: string; allowedPrefix: string } };
    expect(created.token.startsWith('cfbu_m_')).toBe(true);
    expect(created.user.allowedPrefix).toBe('u/alice/');

    // 即使管理员更换个人密码，依然能解密查看协作者密钥且协作者令牌不失效
    env.ADMIN_TOKEN = 'NewPersonalPassword#99';
    const secRes = await call(`/api/users/${created.user.id}/secret`, { headers: authHeaders() });
    expect(secRes.status).toBe(200);
    const secJson = (await secRes.json()) as { token: string };
    expect(secJson.token).toBe(created.token);

    // 协作者不能访问管理员接口
    expect((await call('/api/policy', { headers: authHeaders(created.token) })).status).toBe(403);
    expect((await call('/api/users', { headers: authHeaders(created.token) })).status).toBe(403);

    // 协作者上传 600 KB 成功，自动隔离到 u/alice/
    const chunk600k = new Uint8Array(600 * 1024);
    const up1 = await call('/api/upload?key=shot1.png', {
      method: 'POST',
      headers: { ...authHeaders(created.token), 'Content-Type': 'image/png', 'Content-Length': String(chunk600k.byteLength) },
      body: chunk600k,
    });
    expect(up1.status).toBe(201);
    const up1Json = (await up1.json()) as { object: { key: string; group: string } };
    expect(up1Json.object.key).toBe('u/alice/shot1.png');
    expect(up1Json.object.group).toBe('u/alice');

    // 覆盖已有 600 KB 文件为 400 KB 按差额计算不应触发 1 MB 限额
    const chunk400k = new Uint8Array(400 * 1024);
    const upOverwrite = await call('/api/upload?key=shot1.png', {
      method: 'POST',
      headers: { ...authHeaders(created.token), 'Content-Type': 'image/png', 'Content-Length': String(chunk400k.byteLength) },
      body: chunk400k,
    });
    expect(upOverwrite.status).toBe(201);

    // 再传新 700 KB 触发 1 MB 软空间上限 -> 413 quota_exceeded（且不触发全站短链 N+1 读取）
    const chunk700k = new Uint8Array(700 * 1024);
    const getsBefore = bucket.getCalls;
    const up2 = await call('/api/upload?filename=shot2.png&flat=1', {
      method: 'POST',
      headers: { ...authHeaders(created.token), 'Content-Type': 'image/png', 'Content-Length': String(chunk700k.byteLength) },
      body: chunk700k,
    });
    expect(up2.status).toBe(413);
    expect(bucket.getCalls - getsBefore).toBeLessThanOrEqual(2);
    const up2Json = (await up2.json()) as { code: string };
    expect(up2Json.code).toBe('quota_exceeded');

    // 成员相对分组操作一致性：up -g blog -> ls -g blog -> mv --group archive，禁止跨入他人目录 u/bob
    const upBlog = await call('/api/upload?group=blog&filename=a.png&flat=1', {
      method: 'POST',
      headers: { ...authHeaders(created.token), 'Content-Type': 'image/png', 'Content-Length': '4' },
      body: 'abcd',
    });
    expect(upBlog.status).toBe(201);
    const upBlogJson = (await upBlog.json()) as { object: { key: string } };
    expect(upBlogJson.object.key.startsWith('u/alice/blog/')).toBe(true);
    const lsBlog = await call('/api/objects?group=blog', { headers: authHeaders(created.token) });
    expect(lsBlog.status).toBe(200);
    expect(((await lsBlog.json()) as { count: number }).count).toBe(1);
    expect((await call('/api/objects?group=u/bob', { headers: authHeaders(created.token) })).status).toBe(403);
    const mvArch = await call(`/api/objects/${upBlogJson.object.key}`, {
      method: 'PATCH',
      headers: { ...authHeaders(created.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ moveToGroup: 'archive' }),
    });
    expect(mvArch.status).toBe(200);
    expect(((await mvArch.json()) as { object: { key: string } }).object.key.startsWith('u/alice/archive/')).toBe(true);

    // 协作者建第 1 条短链（站内图片默认 proxy）成功，第 2 条触发 1 条短链上限 -> 429
    const link1 = await call('/api/links', {
      method: 'POST',
      headers: { ...authHeaders(created.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: up1Json.object.key, slug: 'a1' }),
    });
    expect(link1.status).toBe(201);
    const link1Json = (await link1.json()) as { link: { mode: string } };
    expect(link1Json.link.mode).toBe('proxy');

    const link2 = await call('/api/links', {
      method: 'POST',
      headers: { ...authHeaders(created.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'https://example.com', slug: 'a2' }),
    });
    expect(link2.status).toBe(429);

    // 管理员重置密钥后旧密钥立即 401
    const rotRes = await call(`/api/users/${created.user.id}/rotate`, {
      method: 'POST',
      headers: authHeaders(),
    });
    expect(rotRes.status).toBe(200);
    const rotJson = (await rotRes.json()) as { token: string };
    expect(rotJson.token).not.toBe(created.token);
    expect((await call('/api/whoami', { headers: authHeaders(created.token) })).status).toBe(401);
    expect((await call('/api/whoami', { headers: authHeaders(rotJson.token) })).status).toBe(200);

    // 删除协作者但保留文件后，新建同名 alice 不会继承前任目录或前任短链！
    const delKeep = await call(`/api/users/${created.user.id}`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    expect(delKeep.status).toBe(200);

    const newAliceRes = await call('/api/users', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Alice 2', username: 'alice' }),
    });
    expect(newAliceRes.status).toBe(201);
    const newAlice = (await newAliceRes.json()) as { token: string; user: { id: string; allowedPrefix: string } };
    expect(newAlice.user.allowedPrefix).toBe('u/alice-2/');
    expect((await call('/api/links/a1', { headers: authHeaders(newAlice.token) })).status).toBe(403);
    expect((await call('/api/objects/u/alice/shot1.png', { headers: authHeaders(newAlice.token) })).status).toBe(403);

    // 彻底清理新用户
    await call(`/api/users/${newAlice.user.id}?purgeFiles=1`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
  });

  it('completes cross-network CLI Device Login with atomic CAS burn-on-read and POST secret validation', async () => {
    const startRes = await call('/api/auth/cli/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'vps-box' }),
    });
    expect(startRes.status).toBe(201);
    const started = (await startRes.json()) as { code: string; secret: string; loginUrl: string };
    expect(started.loginUrl).toContain(`#cli_code=${started.code}`);

    const poll = (code: string, secret: string) =>
      call('/api/auth/cli/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, secret }),
      });

    // 审批前轮询返回 pending
    const p1 = await poll(started.code, started.secret);
    expect(p1.status).toBe(200);
    expect(((await p1.json()) as { status: string }).status).toBe('pending');

    // 错误 secret 拒绝 403
    const badSecret = await poll(started.code, 'wrongsecret0123456789');
    expect(badSecret.status).toBe(403);

    // 并发批准：基于 R2 ETag CAS 只有 1 个返回 200，另一个返回 409
    const [appA, appB] = await Promise.all([
      call('/api/auth/cli/approve', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: started.code }),
      }),
      call('/api/auth/cli/approve', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: started.code }),
      }),
    ]);
    expect([appA.status, appB.status].sort()).toEqual([200, 409]);

    // 并发消费轮询：基于 R2 ETag CAS 只有 1 个拿到令牌（200），另一个返回 404
    const [pollA, pollB] = await Promise.all([
      poll(started.code, started.secret),
      poll(started.code, started.secret),
    ]);
    expect([pollA.status, pollB.status].sort()).toEqual([200, 404]);
    const winner = pollA.status === 200 ? pollA : pollB;
    const p2Json = (await winner.json()) as { status: string; token: string; role: string };
    expect(p2Json.status).toBe('approved');
    expect(p2Json.token).toBe(ADMIN_TOKEN);
    expect(p2Json.role).toBe('admin');

    // 再次轮询 404
    expect((await poll(started.code, started.secret)).status).toBe(404);
  });

  it('handles GitHub OAuth CSRF rejection, explicit cli_code confirmation, and token reuse across repeat logins', async () => {
    env.GITHUB_CLIENT_ID = 'gh-client-id';
    env.GITHUB_CLIENT_SECRET = 'gh-client-secret';

    const cliStart = (await (await call('/api/auth/cli/start', { method: 'POST' })).json()) as {
      code: string;
      secret: string;
    };

    const oauthStart = await call(`/api/auth/github/start?cli_code=${cliStart.code}`);
    expect(oauthStart.status).toBe(302);
    const ghLoc = new URL(oauthStart.headers.get('Location')!);
    expect(ghLoc.origin).toBe('https://github.com');
    const state = ghLoc.searchParams.get('state')!;
    const setCookie = oauthStart.headers.get('Set-Cookie')!;
    const cookiePair = setCookie.split(';')[0]!;

    const csrfRes = await call(`/api/auth/github/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(csrfRes.status).toBe(302);
    expect(csrfRes.headers.get('Location')).toContain('#oauth_error=');

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('github.com/login/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'gho_mock' }), { status: 200 });
      }
      if (url.includes('api.github.com/user')) {
        return new Response(
          JSON.stringify({
            id: 424242,
            login: 'octocat',
            name: 'Octo Cat',
            avatar_url: 'https://avatars.githubusercontent.com/u/424242',
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const cb1 = await call(`/api/auth/github/callback?code=goodcode&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: cookiePair },
    });
    expect(cb1.status).toBe(302);
    const cbLoc1 = cb1.headers.get('Location')!;
    expect(cbLoc1).toContain('#oauth=');
    // 安全校验：OAuth 仅回传 cli_code 到前端确认弹窗，不静默自动批准 CLI 票据
    expect(cbLoc1).toContain(`&cli_code=${cliStart.code}`);

    const stillPending = (await (
      await call('/api/auth/cli/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: cliStart.code, secret: cliStart.secret }),
      })
    ).json()) as { status: string };
    expect(stillPending.status).toBe('pending');

    // 从 #oauth= 解码新令牌并模拟用户在确认弹窗中显式点击批准
    const oauthFrag = new URLSearchParams(cbLoc1.split('#')[1]!).get('oauth')!;
    const oauthObj = JSON.parse(Buffer.from(oauthFrag, 'base64url').toString('utf8')) as { token: string };
    expect(oauthObj.token.startsWith('cfbu_gh_424242.')).toBe(true);

    const approveCli = await call('/api/auth/cli/approve', {
      method: 'POST',
      headers: { ...authHeaders(oauthObj.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: cliStart.code }),
    });
    expect(approveCli.status).toBe(200);

    const polled = (await (
      await call('/api/auth/cli/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: cliStart.code, secret: cliStart.secret }),
      })
    ).json()) as { status: string; token: string; name: string };
    expect(polled.status).toBe('approved');
    expect(polled.token).toBe(oauthObj.token);
    expect(polled.name).toBe('u:octocat');

    // 同一 GitHub 用户第二次登录：复用原个人令牌，不踢掉之前登录的终端
    const oauthStart2 = await call('/api/auth/github/start');
    const state2 = new URL(oauthStart2.headers.get('Location')!).searchParams.get('state')!;
    const cookie2 = oauthStart2.headers.get('Set-Cookie')!.split(';')[0]!;
    const cb2 = await call(`/api/auth/github/callback?code=goodcode2&state=${encodeURIComponent(state2)}`, {
      headers: { Cookie: cookie2 },
    });
    expect(cb2.status).toBe(302);
    const whoOldToken = await call('/api/whoami', { headers: authHeaders(polled.token) });
    expect(whoOldToken.status).toBe(200);
  });

  it('paginates objects without dropping items and moves nested keys cleanly into default group', async () => {
    for (let i = 1; i <= 5; i++) {
      await call(`/api/upload?key=blog/2026-12/img-${i}.png`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'image/png' },
        body: `img-${i}`,
      });
    }

    const page1Res = await call('/api/objects?group=blog&limit=3', { headers: authHeaders() });
    const page1 = (await page1Res.json()) as { items: Array<{ key: string }>; nextCursor: string | null };
    expect(page1.items.length).toBe(3);
    expect(page1.nextCursor).not.toBeNull();

    const page2Res = await call(`/api/objects?group=blog&limit=3&cursor=${encodeURIComponent(page1.nextCursor!)}`, {
      headers: authHeaders(),
    });
    const page2 = (await page2Res.json()) as { items: Array<{ key: string }>; nextCursor: string | null };
    expect(page2.items.length).toBe(2);
    expect(page2.nextCursor).toBeNull();

    const mvRes = await call('/api/objects/blog/2026-12/img-1.png', {
      method: 'PATCH',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ moveToGroup: 'default' }),
    });
    expect(mvRes.status).toBe(200);
    const mvJson = (await mvRes.json()) as { object: { key: string; group: string } };
    expect(mvJson.object.key).toBe('img-1.png');
    expect(mvJson.object.group).toBe('default');

    const defaultListRes = await call('/api/objects?group=default', { headers: authHeaders() });
    const defaultList = (await defaultListRes.json()) as { items: Array<{ key: string }> };
    expect(defaultList.items.map((x) => x.key)).toContain('img-1.png');

    const badUser = await call('/api/users/%E0%A4%A', {
      method: 'DELETE',
      headers: authHeaders(),
    });
    expect(badUser.status).toBe(400);
  });

  it('supports page-based pagination sorted globally by upload time, search totals, clamping, cache invalidation, and member isolation', async () => {
    // 故意按逆字母顺序写入多个目录，验证按上传时间全局降序而非按 key 字母分页
    const keys = [
      'a/old-1.png',
      'a/old-2.png',
      'm/mid-3.png',
      'root-4.png',
      'z/new-5.png',
    ];
    for (const key of keys) {
      const res = await call(`/api/upload?key=${encodeURIComponent(key)}`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'image/png' },
        body: `data-${key}`,
      });
      expect(res.status).toBe(201);
    }

    // 第 1 页（每页 2 条）必须拿到最新上传的 z/new-5.png 与 root-4.png
    const p1Res = await call('/api/objects?page=1&limit=2', { headers: authHeaders() });
    expect(p1Res.status).toBe(200);
    const p1 = (await p1Res.json()) as {
      items: Array<{ key: string }>;
      page: number;
      limit: number;
      total: number;
      totalPages: number;
      hasPrev: boolean;
      hasNext: boolean;
      truncated: boolean;
    };
    expect(p1.page).toBe(1);
    expect(p1.limit).toBe(2);
    expect(p1.total).toBe(5);
    expect(p1.totalPages).toBe(3);
    expect(p1.hasPrev).toBe(false);
    expect(p1.hasNext).toBe(true);
    expect(p1.truncated).toBe(false);
    expect(p1.items.map((x) => x.key)).toEqual(['z/new-5.png', 'root-4.png']);

    // 第 2 页与第 3 页
    const p2 = (await (await call('/api/objects?page=2&limit=2', { headers: authHeaders() })).json()) as typeof p1;
    expect(p2.page).toBe(2);
    expect(p2.hasPrev).toBe(true);
    expect(p2.hasNext).toBe(true);
    expect(p2.items.map((x) => x.key)).toEqual(['m/mid-3.png', 'a/old-2.png']);

    const p3 = (await (await call('/api/objects?page=3&limit=2', { headers: authHeaders() })).json()) as typeof p1;
    expect(p3.page).toBe(3);
    expect(p3.hasPrev).toBe(true);
    expect(p3.hasNext).toBe(false);
    expect(p3.items.map((x) => x.key)).toEqual(['a/old-1.png']);

    // 页码越界自动收敛到末页
    const clamped = (await (await call('/api/objects?page=99&limit=2', { headers: authHeaders() })).json()) as typeof p1;
    expect(clamped.page).toBe(3);
    expect(clamped.items.map((x) => x.key)).toEqual(['a/old-1.png']);

    // 搜索与 default 根目录筛选的分页总数精确
    const qRes = (await (await call('/api/objects?page=1&limit=1&q=old', { headers: authHeaders() })).json()) as typeof p1;
    expect(qRes.total).toBe(2);
    expect(qRes.totalPages).toBe(2);
    expect(qRes.items.map((x) => x.key)).toEqual(['a/old-2.png']);

    const defRes = (await (await call('/api/objects?page=1&limit=10&group=default', { headers: authHeaders() })).json()) as typeof p1;
    expect(defRes.total).toBe(1);
    expect(defRes.items.map((x) => x.key)).toEqual(['root-4.png']);

    // 删除最后一条记录后，原第 3 页刷新自动缓存失效并回落到第 2 页
    expect((await call('/api/objects/a/old-1.png', { method: 'DELETE', headers: authHeaders() })).status).toBe(200);
    const afterDel = (await (await call('/api/objects?page=3&limit=2', { headers: authHeaders() })).json()) as typeof p1;
    expect(afterDel.total).toBe(4);
    expect(afterDel.totalPages).toBe(2);
    expect(afterDel.page).toBe(2);
    expect(afterDel.items.map((x) => x.key)).toEqual(['m/mid-3.png', 'a/old-2.png']);

    // 协作者使用 page 分页时严格隔离在个人目录内
    const createUser = await call('/api/users', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Bob', username: 'bob' }),
    });
    const { token: bobToken } = (await createUser.json()) as { token: string };
    await call('/api/upload?key=first.png', {
      method: 'POST',
      headers: { ...authHeaders(bobToken), 'Content-Type': 'image/png' },
      body: 'bob-1',
    });
    await call('/api/upload?key=second.png', {
      method: 'POST',
      headers: { ...authHeaders(bobToken), 'Content-Type': 'image/png' },
      body: 'bob-2',
    });

    const bobPage = (await (await call('/api/objects?page=1&limit=1', { headers: authHeaders(bobToken) })).json()) as typeof p1;
    expect(bobPage.total).toBe(2);
    expect(bobPage.totalPages).toBe(2);
    expect(bobPage.items.map((x) => x.key)).toEqual(['u/bob/second.png']);

    // page 与 cursor 同传时按文档约定以 page 模式优先
    const mixedRes = await call('/api/objects?page=1&limit=2&cursor=9999', { headers: authHeaders() });
    expect(mixedRes.status).toBe(200);
    const mixed = (await mixedRes.json()) as typeof p1 & { nextCursor: string | null };
    expect(mixed.page).toBe(1);
    expect(mixed.total).toBe(6);
    expect(mixed.totalPages).toBe(3);
    expect(mixed.hasPrev).toBe(false);
    expect(mixed.hasNext).toBe(true);
    expect(mixed.nextCursor).toBeNull();
  });

  it('returns continuation nextCursor when page scan hits the 20,000-object safety limit', async () => {
    const baseTime = Date.now() - 30_000_000;
    const payload = new Uint8Array(1);
    for (let i = 0; i < 20_001; i++) {
      const key = `bulk/${String(i).padStart(5, '0')}.png`;
      bucket.store.set(key, {
        key,
        data: payload,
        etag: `e-${i}`,
        uploaded: new Date(baseTime + i * 1000),
        httpMetadata: { contentType: 'image/png' },
        customMetadata: { visibility: 'public', disabled: '0', owner: 'admin' },
      });
    }

    const res = await call('/api/objects?group=bulk&page=1&limit=1', { headers: authHeaders() });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      items: Array<{ key: string }>;
      total: number;
      truncated: boolean;
      nextCursor: string | null;
    };
    expect(json.truncated).toBe(true);
    expect(json.total).toBe(20_000);
    expect(json.nextCursor).toBeTruthy();

    // 通过返回的 nextCursor 切换游标续读，可以访问到超出 20,000 上限的第 20,001 个对象
    const contRes = await call(
      `/api/objects?group=bulk&limit=5&cursor=${encodeURIComponent(json.nextCursor!)}`,
      { headers: authHeaders() },
    );
    expect(contRes.status).toBe(200);
    const cont = (await contRes.json()) as {
      items: Array<{ key: string }>;
      nextCursor: string | null;
    };
    expect(cont.items.map((x) => x.key)).toEqual(['bulk/20000.png']);
    expect(cont.nextCursor).toBeNull();
  });

  it('returns lightweight summary on /api/objects?page=1&summary=1 with strict collaborator isolation', async () => {
    await call('/api/upload?key=blog/a.png', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'image/png' },
      body: '123456',
    });
    await call('/api/upload?key=private/p.png', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'image/png' },
      body: '1234',
    });
    await call('/api/upload?key=root.png', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'image/png' },
      body: '12',
    });

    const createUser = await call('/api/users', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Dana', username: 'dana', quotaMb: 2 }),
    });
    const { token: danaToken } = (await createUser.json()) as { token: string };
    await call('/api/upload?key=pic.png', {
      method: 'POST',
      headers: { ...authHeaders(danaToken), 'Content-Type': 'image/png' },
      body: '12345678',
    });

    // 管理员无筛选 page=1&summary=1：返回全站轻量摘要（省略 totalLinks / byExtension / analytics）
    const adminRes = await call('/api/objects?page=1&limit=10&summary=1', { headers: authHeaders() });
    expect(adminRes.status).toBe(200);
    const adminJson = (await adminRes.json()) as {
      total: number;
      summary?: {
        totalObjects: number;
        totalBytes: number;
        groups: Array<{ name: string; count: number; isPrivate: boolean }>;
        truncated: boolean;
        totalLinks?: number;
        byExtension?: unknown;
        analytics?: unknown;
      };
    };
    expect(adminJson.total).toBe(4);
    expect(adminJson.summary).toBeDefined();
    expect(adminJson.summary!.totalObjects).toBe(4);
    expect(adminJson.summary!.totalBytes).toBe(6 + 4 + 2 + 8);
    expect(adminJson.summary!.truncated).toBe(false);
    expect(adminJson.summary!.totalLinks).toBeUndefined();
    expect(adminJson.summary!.byExtension).toBeUndefined();
    expect(adminJson.summary!.analytics).toBeUndefined();
    const privGroup = adminJson.summary!.groups.find((g) => g.name === 'private');
    expect(privGroup?.isPrivate).toBe(true);

    // 传入 group / q 筛选时不返回 summary
    const groupedJson = (await (
      await call('/api/objects?page=1&group=blog&summary=1', { headers: authHeaders() })
    ).json()) as { summary?: unknown };
    expect(groupedJson.summary).toBeUndefined();

    const searchJson = (await (
      await call('/api/objects?page=1&q=root&summary=1', { headers: authHeaders() })
    ).json()) as { summary?: unknown };
    expect(searchJson.summary).toBeUndefined();

    // 协作者请求 summary=1 时严格只汇总本人目录及个人配额
    const memberRes = await call('/api/objects?page=1&limit=10&summary=1', {
      headers: authHeaders(danaToken),
    });
    expect(memberRes.status).toBe(200);
    const memberJson = (await memberRes.json()) as {
      summary?: {
        totalObjects: number;
        totalBytes: number;
        memberQuotaBytes?: number;
        quotaBytes: number;
        groups: Array<{ name: string; count: number }>;
      };
    };
    expect(memberJson.summary).toBeDefined();
    expect(memberJson.summary!.totalObjects).toBe(1);
    expect(memberJson.summary!.totalBytes).toBe(8);
    expect(memberJson.summary!.memberQuotaBytes).toBe(2 * 1024 * 1024);
    expect(memberJson.summary!.quotaBytes).toBe(2 * 1024 * 1024);
    expect(memberJson.summary!.groups.map((g) => g.name)).toEqual(['u/dana']);
  });

  it('keeps gallery list cache warm across short-link mutations and uses conditional put for short links', async () => {
    await call('/api/upload?key=blog/a.png', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'image/png' },
      body: 'img-a',
    });

    // 首次列举写入媒体列表缓存
    const listsBefore = bucket.listCalls;
    expect((await call('/api/objects?page=1', { headers: authHeaders() })).status).toBe(200);
    expect(bucket.listCalls).toBe(listsBefore + 1);

    // 创建与删除短链使用条件写入（0 次 head），且不使媒体列表缓存失效
    const headsBeforeCreate = bucket.headCalls;
    const createLink = await call('/api/links', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'https://example.com/a', slug: 'keep-cache' }),
    });
    expect(createLink.status).toBe(201);
    expect(bucket.headCalls).toBe(headsBeforeCreate);

    // 同名短链并发/重复创建通过 R2 onlyIf 条件写入防重返回 409（0 次 head）
    const dupLink = await call('/api/links', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'https://example.com/b', slug: 'keep-cache' }),
    });
    expect(dupLink.status).toBe(409);
    expect(bucket.headCalls).toBe(headsBeforeCreate);

    const [c1, c2] = await Promise.all([
      call('/api/links', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'https://example.com/c1', slug: 'race-slug' }),
      }),
      call('/api/links', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'https://example.com/c2', slug: 'race-slug' }),
      }),
    ]);
    expect([c1.status, c2.status].sort()).toEqual([201, 409]);

    // 此时再次拉取图库列表应命中媒体缓存（不触发 R2 list）
    const listsAfterLinks = bucket.listCalls;
    expect((await call('/api/objects?page=1', { headers: authHeaders() })).status).toBe(200);
    expect(bucket.listCalls).toBe(listsAfterLinks);

    // 删除短链同样不使媒体列表缓存失效
    expect((await call('/api/links/keep-cache', { method: 'DELETE', headers: authHeaders() })).status).toBe(200);
    expect((await call('/api/objects?page=1', { headers: authHeaders() })).status).toBe(200);
    expect(bucket.listCalls).toBe(listsAfterLinks);

    // 上传新对象后应正常失效媒体列表缓存
    await call('/api/upload?key=blog/b.png', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'image/png' },
      body: 'img-b',
    });
    expect((await call('/api/objects?page=1', { headers: authHeaders() })).status).toBe(200);
    expect(bucket.listCalls).toBe(listsAfterLinks + 1);
  });

  it('skips signing-secret derivation for unsigned public requests and merges HEAD->GET on cache MISS/non-cached GET', async () => {
    await call('/api/upload?key=blog/pub.png', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'image/png' },
      body: 'public-bytes',
    });

    // 构造模拟 Edge Cache（与真实 Cache API 一致：put 时消费并缓冲正文，match 时返回独立 Response）
    const cacheStore = new Map<string, { status: number; headers: Headers; body: ArrayBuffer }>();
    let cacheMatchCalls = 0;
    let cachePutCalls = 0;
    let cacheDeleteCalls = 0;
    (globalThis as { caches?: unknown }).caches = {
      default: {
        async match(req: Request) {
          cacheMatchCalls++;
          const hit = cacheStore.get(req.url);
          return hit
            ? new Response(hit.body.slice(0), {
                status: hit.status,
                headers: new Headers(hit.headers),
              })
            : undefined;
        },
        async put(req: Request, res: Response) {
          cachePutCalls++;
          const body = await res.arrayBuffer();
          cacheStore.set(req.url, {
            status: res.status,
            headers: new Headers(res.headers),
            body,
          });
        },
        async delete(req: Request) {
          cacheDeleteCalls++;
          return cacheStore.delete(req.url);
        },
      },
    };

    const signSpy = vi.spyOn(crypto.subtle, 'sign');
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');

    // 1. 纯公开页列表不派生签名密钥
    const listRes = await call('/api/objects?page=1', { headers: authHeaders() });
    expect(listRes.status).toBe(200);
    expect(signSpy).not.toHaveBeenCalled();
    expect(importSpy).not.toHaveBeenCalled();

    // 2. 无签名公开 GET：即使不配置 SIGNING_SECRET/VAULT_KEY/ADMIN_TOKEN 也能正常返回，
    // 且 Cache MISS 只做 1 次对象 get（0 次 head），并写入 Edge Cache
    const publicEnv: WorkerEnv = { BUCKET: bucket as unknown as R2Bucket };
    const headsBefore = bucket.headCalls;
    const getsBefore = bucket.getCalls;
    const missRes = await worker.fetch(new Request('https://img.example.com/blog/pub.png'), publicEnv);
    expect(missRes.status).toBe(200);
    expect(await missRes.text()).toBe('public-bytes');
    expect(signSpy).not.toHaveBeenCalled();
    expect(importSpy).not.toHaveBeenCalled();
    expect(bucket.headCalls).toBe(headsBefore);
    // 仅 policy + object 两次 get（对象本身 1 次 get、0 次 head）
    expect(bucket.getCalls - getsBefore).toBe(2);
    expect(cacheMatchCalls).toBe(1);
    expect(cachePutCalls).toBe(1);

    // 3. Cache HIT：只做 1 次 R2 head 强一致校验，0 次对象 get
    const headsBeforeHit = bucket.headCalls;
    const getsBeforeHit = bucket.getCalls;
    const hitRes = await worker.fetch(new Request('https://img.example.com/blog/pub.png'), publicEnv);
    expect(hitRes.status).toBe(200);
    expect(await hitRes.text()).toBe('public-bytes');
    expect(bucket.headCalls).toBe(headsBeforeHit + 1);
    // 仅 policy 1 次 get，对象本体 0 次 get
    expect(bucket.getCalls - getsBeforeHit).toBe(1);

    // 4. 批删超过 10 个对象时不触发逐对象 cache.delete 风暴，且已缓存对象立即 404
    const bulkKeys = ['blog/pub.png'];
    for (let i = 0; i < 11; i++) {
      const k = `blog/bulk-${i}.png`;
      await call(`/api/upload?key=${encodeURIComponent(k)}`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'image/png' },
        body: `d-${i}`,
      });
      bulkKeys.push(k);
    }
    const delCacheBefore = cacheDeleteCalls;
    const batchDel = await call('/api/objects/batch-delete', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: bulkKeys }),
    });
    expect(batchDel.status).toBe(200);
    expect(cacheDeleteCalls).toBe(delCacheBefore);
    // 虽未驱逐 Edge Cache，但命中缓存前强一致校验 R2 HEAD，立即 404
    expect((await worker.fetch(new Request('https://img.example.com/blog/pub.png'), publicEnv)).status).toBe(404);
  });

  it('handles weak/multi/wildcard If-None-Match 304, signed 304 no-store, If-Range fallback 200, and cacheMaxAge=0', async () => {
    const payload = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
    const upRes = await call('/api/upload?key=blog/range.bin', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/octet-stream' },
      body: payload,
    });
    const upJson = (await upRes.json()) as { object: { etag: string } };
    const etag = upJson.object.etag; // e.g. "etag-1"

    // 弱 ETag、逗号分隔多 ETag、通配符 * 均返回 304 且不读正文
    const getsBefore304 = bucket.getCalls;
    const weak304 = await call('/blog/range.bin', { headers: { 'If-None-Match': `W/${etag}` } });
    expect(weak304.status).toBe(304);
    expect(weak304.headers.get('Cache-Control')).toContain('public');

    const multi304 = await call('/blog/range.bin', {
      headers: { 'If-None-Match': `"other-1", W/${etag}, "other-2"` },
    });
    expect(multi304.status).toBe(304);

    const star304 = await call('/blog/range.bin', { headers: { 'If-None-Match': '*' } });
    expect(star304.status).toBe(304);
    // 3 次请求只读了 3 次 policy，0 次对象正文 get
    expect(bucket.getKeys.slice(getsBefore304).every((k) => k === POLICY_KEY)).toBe(true);

    // 签名外链即使命中 304，Cache-Control 也必须是 private, no-store
    const signRes = await call('/api/sign', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'blog/range.bin', ttl: '1h' }),
    });
    const signedUrl = new URL(((await signRes.json()) as { url: string }).url);
    const signed304 = await call(`${signedUrl.pathname}${signedUrl.search}`, {
      headers: { 'If-None-Match': etag },
    });
    expect(signed304.status).toBe(304);
    expect(signed304.headers.get('Cache-Control')).toBe('private, no-store');

    // Range + 匹配强 If-Range -> 206；不匹配 If-Range 或弱 If-Range -> 200 完整正文
    const r206 = await call('/blog/range.bin', {
      headers: { Range: 'bytes=1-3', 'If-Range': etag },
    });
    expect(r206.status).toBe(206);
    expect([...new Uint8Array(await r206.arrayBuffer())]).toEqual([20, 30, 40]);

    const rMismatch = await call('/blog/range.bin', {
      headers: { Range: 'bytes=1-3', 'If-Range': '"stale-etag"' },
    });
    expect(rMismatch.status).toBe(200);
    expect([...new Uint8Array(await rMismatch.arrayBuffer())]).toEqual([...payload]);

    const rWeak = await call('/blog/range.bin', {
      headers: { Range: 'bytes=1-3', 'If-Range': `W/${etag}` },
    });
    expect(rWeak.status).toBe(200);
    expect((await rWeak.arrayBuffer()).byteLength).toBe(payload.byteLength);

    // cacheMaxAge = 0 时不走 Edge Cache，且普通 GET 直接单次 R2 get（0 次 head）
    await call('/api/policy', {
      method: 'PUT',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ cacheMaxAge: 0 }),
    });
    let cacheMatchCalls = 0;
    let cachePutCalls = 0;
    (globalThis as { caches?: unknown }).caches = {
      default: {
        async match() {
          cacheMatchCalls++;
          return undefined;
        },
        async put() {
          cachePutCalls++;
        },
        async delete() {
          return false;
        },
      },
    };
    const headsBeforeZero = bucket.headCalls;
    const zeroRes = await call('/blog/range.bin');
    expect(zeroRes.status).toBe(200);
    expect(zeroRes.headers.get('Cache-Control')).toBe('public, max-age=0');
    expect(cacheMatchCalls).toBe(0);
    expect(cachePutCalls).toBe(0);
    expect(bucket.headCalls).toBe(headsBeforeZero);
  });

  it('skips rewriting object on no-op PATCH', async () => {
    const up = (await (
      await call('/api/upload?key=blog/static.png', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'image/png' },
        body: 'unchanged-bytes',
      })
    ).json()) as { object: { etag: string } };

    const getsBefore = bucket.getCalls;
    const putsBefore = bucket.putCalls;
    const patchRes = await call('/api/objects/blog/static.png', {
      method: 'PATCH',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'public', disabled: false, moveToGroup: 'blog' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { object: { etag: string } };
    expect(patched.object.etag).toBe(up.object.etag);
    // 除 loadPolicy 外，未对对象执行 get 或 put
    expect(bucket.getKeys.slice(getsBefore)).toEqual([POLICY_KEY]);
    expect(bucket.putCalls).toBe(putsBefore);
  });

  it('skips loading _cfbed/policy.json on /api/auth/cli/poll, unconfigured /api/health, and external /s/<slug> redirects', async () => {
    // 1. 无 GitHub OAuth 配置时 /api/health 跳过 loadPolicy
    const idx1 = bucket.getKeys.length;
    const healthRes = await call('/api/health');
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { githubOAuth: boolean; githubOAuthConfigured: boolean };
    expect(healthJson.githubOAuth).toBe(false);
    expect(healthJson.githubOAuthConfigured).toBe(false);
    expect(bucket.getKeys.slice(idx1)).not.toContain(POLICY_KEY);

    // 2. /api/auth/cli/poll 跳过 loadPolicy
    const started = (await (await call('/api/auth/cli/start', { method: 'POST' })).json()) as {
      code: string;
      secret: string;
    };
    const idx2 = bucket.getKeys.length;
    const pollRes = await call('/api/auth/cli/poll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: started.code, secret: started.secret }),
    });
    expect(pollRes.status).toBe(200);
    expect(bucket.getKeys.slice(idx2)).not.toContain(POLICY_KEY);

    // 3. 外部 URL 短链 /s/<slug> 直接 302 跳转，不读 _cfbed/policy.json
    await call('/api/links', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'https://example.org/landing', slug: 'ext1' }),
    });
    const idx3 = bucket.getKeys.length;
    const extRes = await call('/s/ext1');
    expect(extRes.status).toBe(302);
    expect(extRes.headers.get('Location')).toBe('https://example.org/landing');
    expect(bucket.getKeys.slice(idx3)).not.toContain(POLICY_KEY);

    // 4. 图片短链仍正常延迟加载策略并代理输出
    await call('/api/upload?key=blog/photo.png', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'image/png' },
      body: 'img-body',
    });
    await call('/api/links', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'blog/photo.png', slug: 'img1' }),
    });
    const imgShort = await call('/s/img1');
    expect(imgShort.status).toBe(200);
    expect(await imgShort.text()).toBe('img-body');
  });

  it('early-stops collaborator prefix byte scan and link count scan once soft quota is exceeded', async () => {
    await call('/api/policy', {
      method: 'PUT',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberQuotaMb: 1, memberMaxLinks: 2 }),
    });
    const createUser = await call('/api/users', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Charlie', username: 'charlie' }),
    });
    const { token: charlieToken, user: charlie } = (await createUser.json()) as {
      token: string;
      user: { id: string; allowedPrefix: string };
    };

    // 在 u/charlie/ 下写入 2,500 个 2 KB 文件（总计 5 MB，跨越 3 页 R2 list，第 1 页即超过 1 MB 限额）
    const chunk2k = new Uint8Array(2048);
    const now = Date.now();
    for (let i = 0; i < 2500; i++) {
      const k = `${charlie.allowedPrefix}f-${String(i).padStart(4, '0')}.png`;
      bucket.store.set(k, {
        key: k,
        data: chunk2k,
        etag: `ce-${i}`,
        uploaded: new Date(now + i),
        httpMetadata: { contentType: 'image/png' },
        customMetadata: { visibility: 'public', disabled: '0', owner: 'u:charlie' },
      });
    }

    const listsBeforeUpload = bucket.listCalls;
    const upRes = await call('/api/upload?filename=over.png&flat=1', {
      method: 'POST',
      headers: {
        ...authHeaders(charlieToken),
        'Content-Type': 'image/png',
        'Content-Length': '1024',
      },
      body: new Uint8Array(1024),
    });
    expect(upRes.status).toBe(413);
    // 仅扫描第 1 页就触发早停（1 次 list 而非 3 次）
    expect(bucket.listCalls - listsBeforeUpload).toBe(1);

    // 写入 1,500 条短链记录（第 1 页内就包含 >= 2 条属于 charlie 的短链）
    const linkPayload = new TextEncoder().encode('{}');
    for (let i = 0; i < 1500; i++) {
      const k = `_cfbed/links/l-${String(i).padStart(4, '0')}.json`;
      bucket.store.set(k, {
        key: k,
        data: linkPayload,
        etag: `le-${i}`,
        uploaded: new Date(now + i),
        httpMetadata: { contentType: 'application/json' },
        customMetadata: {
          owner: i < 5 ? 'u:charlie' : 'admin',
          owner_id: i < 5 ? charlie.id : 'admin',
        },
      });
    }

    const listsBeforeLink = bucket.listCalls;
    const linkRes = await call('/api/links', {
      method: 'POST',
      headers: { ...authHeaders(charlieToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'https://example.com/early' }),
    });
    expect(linkRes.status).toBe(429);
    // 第 1 页达到 maxLinks=2 即早停（1 次 list 而非 2 次）
    expect(bucket.listCalls - listsBeforeLink).toBe(1);
  });

  it('prevents concurrent stale stats scan from backfilling statsCache after invalidation', async () => {
    await call('/api/upload?key=blog/init.png', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'image/png' },
      body: 'init',
    });

    // 在首次 /api/stats 扫描中途挂起，并在此期间并发创建短链（触发 invalidateStatsCache -> statsEpoch++）
    const origList = bucket.list.bind(bucket);
    let releaseScan!: () => void;
    let scanEntered!: () => void;
    const scanEnteredPromise = new Promise<void>((resolve) => {
      scanEntered = resolve;
    });
    const gatePromise = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    let intercepted = false;
    bucket.list = async (options?: R2ListOptions) => {
      const result = await origList(options);
      if (!intercepted && !options?.prefix) {
        intercepted = true;
        scanEntered();
        await gatePromise;
      }
      return result;
    };

    const staleStatsReq = call('/api/stats', { headers: authHeaders() });
    await scanEnteredPromise;

    // 扫描进行中创建一条新短链，使 statsEpoch 递增
    const linkCreate = await call('/api/links', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'https://example.com/epoch', slug: 'epoch1' }),
    });
    expect(linkCreate.status).toBe(201);

    releaseScan();
    const staleRes = await staleStatsReq;
    expect(staleRes.status).toBe(200);
    const staleJson = (await staleRes.json()) as { stats: { totalLinks: number } };
    expect(staleJson.stats.totalLinks).toBe(0);

    // 后续普通 /api/stats（不带 ?fresh=1）必须不会命中被旧扫描污染的缓存，应返回最新 totalLinks=1
    bucket.list = origList;
    const freshRes = await call('/api/stats', { headers: authHeaders() });
    expect(freshRes.status).toBe(200);
    const freshJson = (await freshRes.json()) as { stats: { totalLinks: number } };
    expect(freshJson.stats.totalLinks).toBe(1);
  });

  it('routes custom /_ui/ shortLinkPrefix before ASSETS fallback while keeping /s/ fast path', async () => {
    const polRes = await call('/api/policy', {
      method: 'PUT',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shortLinkPrefix: '/_ui/' }),
    });
    expect(polRes.status).toBe(200);

    await call('/api/links', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'https://example.com/custom-ui-prefix', slug: 'go1' }),
    });

    const customRes = await call('/_ui/go1');
    expect(customRes.status).toBe(302);
    expect(customRes.headers.get('Location')).toBe('https://example.com/custom-ui-prefix');

    // 默认保留路径 /s/<slug> 仍走免策略快速跳转
    const idx = bucket.getKeys.length;
    const defaultRes = await call('/s/go1');
    expect(defaultRes.status).toBe(302);
    expect(defaultRes.headers.get('Location')).toBe('https://example.com/custom-ui-prefix');
    expect(bucket.getKeys.slice(idx)).not.toContain(POLICY_KEY);
  });

  it('evaluates If-None-Match before Range (304 for GET/HEAD/out-of-range) and protects Range/If-Range against concurrent overwrite', async () => {
    const v1 = new TextEncoder().encode('0123456789');
    const up1 = (await (
      await call('/api/upload?key=blog/ver.bin', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/octet-stream' },
        body: v1,
      })
    ).json()) as { object: { etag: string } };
    const etagV1 = up1.object.etag;

    // 1. Range + 匹配 If-None-Match（含弱 ETag、HEAD+Range、越界 Range + *）均应先返回 304（RFC 9110 §14.2）
    const getsBefore304 = bucket.getCalls;
    const getRangeInm = await call('/blog/ver.bin', {
      headers: { Range: 'bytes=0-3', 'If-None-Match': `W/${etagV1}` },
    });
    expect(getRangeInm.status).toBe(304);

    const headRangeInm = await call('/blog/ver.bin', {
      method: 'HEAD',
      headers: { Range: 'bytes=0-3', 'If-None-Match': etagV1 },
    });
    expect(headRangeInm.status).toBe(304);

    const oobRangeStar = await call('/blog/ver.bin', {
      headers: { Range: 'bytes=9999-10000', 'If-None-Match': '*' },
    });
    expect(oobRangeStar.status).toBe(304);
    expect(bucket.getKeys.slice(getsBefore304).every((k) => k === POLICY_KEY)).toBe(true);

    // 2. HEAD→GET 期间同名覆盖：If-Range 原匹配 v1，但条件 GET 检测到版本已变为 v2，应回退返回完整 v2（200）而非跨版本 206
    const origHead = bucket.head.bind(bucket);
    let swapped = false;
    bucket.head = async (key: string) => {
      const res = await origHead(key);
      if (!swapped && key === 'blog/ver.bin') {
        swapped = true;
        await bucket.put('blog/ver.bin', 'ABCDEFGHIJKLMNOP', {
          httpMetadata: { contentType: 'application/octet-stream' },
          customMetadata: { visibility: 'public', disabled: '0', owner: 'admin' },
        });
      }
      return res;
    };

    const raceRes = await call('/blog/ver.bin', {
      headers: { Range: 'bytes=2-5', 'If-Range': etagV1 },
    });
    expect(raceRes.status).toBe(200);
    expect(await raceRes.text()).toBe('ABCDEFGHIJKLMNOP');
    expect(raceRes.headers.get('ETag')).not.toBe(etagV1);

    // 3. HEAD→GET 期间同名覆盖为 disabled=1：重新读取后必须校验最新权限并返回 403
    const v2Head = await origHead('blog/ver.bin');
    const etagV2 = v2Head!.httpEtag;
    let disabledSwap = false;
    bucket.head = async (key: string) => {
      const res = await origHead(key);
      if (!disabledSwap && key === 'blog/ver.bin') {
        disabledSwap = true;
        await bucket.put('blog/ver.bin', 'DISABLED_NEW_BODY', {
          httpMetadata: { contentType: 'application/octet-stream' },
          customMetadata: { visibility: 'public', disabled: '1', owner: 'admin' },
        });
      }
      return res;
    };

    const disabledRaceRes = await call('/blog/ver.bin', {
      headers: { Range: 'bytes=0-4', 'If-Range': etagV2 },
    });
    expect(disabledRaceRes.status).toBe(403);
    bucket.head = origHead;
  });

  it('refreshes Cache-Control max-age on Edge Cache HIT after lowering positive policy.cacheMaxAge', async () => {
    await call('/api/upload?key=blog/ttl.png', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'image/png' },
      body: 'ttl-body',
    });

    const cacheStore = new Map<string, { status: number; headers: Headers; body: ArrayBuffer }>();
    (globalThis as { caches?: unknown }).caches = {
      default: {
        async match(req: Request) {
          const hit = cacheStore.get(req.url);
          if (!hit) return undefined;
          const headers = new Headers(hit.headers);
          headers.set('Age', '42');
          return new Response(hit.body.slice(0), { status: hit.status, headers });
        },
        async put(req: Request, res: Response) {
          const body = await res.arrayBuffer();
          cacheStore.set(req.url, { status: res.status, headers: new Headers(res.headers), body });
        },
        async delete(req: Request) {
          return cacheStore.delete(req.url);
        },
      },
    };

    // 首次请求以默认 cacheMaxAge=2592000 写入 Edge Cache
    const first = await call('/blog/ttl.png');
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('public, max-age=2592000');

    // 将 cacheMaxAge 下调为 60 秒
    expect(
      (
        await call('/api/policy', {
          method: 'PUT',
          headers: { ...authHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ cacheMaxAge: 60 }),
        })
      ).status,
    ).toBe(200);

    // 路径 1 Edge Cache HIT：0 次对象 get，保留 Age 头并下发最新 max-age=60
    const getsBeforeHit1 = bucket.getCalls;
    const hit1 = await call('/blog/ttl.png');
    expect(hit1.status).toBe(200);
    expect(await hit1.text()).toBe('ttl-body');
    expect(hit1.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(hit1.headers.get('Age')).toBe('42');
    expect(bucket.getKeys.slice(getsBeforeHit1)).toEqual([POLICY_KEY]);

    // 路径 3（带未匹配 If-None-Match 的公开 GET）Edge Cache HIT：同样保留 Age 并下发 max-age=60
    const getsBeforeHit3 = bucket.getCalls;
    const hit3 = await call('/blog/ttl.png', {
      headers: { 'If-None-Match': '"non-matching-etag"' },
    });
    expect(hit3.status).toBe(200);
    expect(await hit3.text()).toBe('ttl-body');
    expect(hit3.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(hit3.headers.get('Age')).toBe('42');
    expect(bucket.getKeys.slice(getsBeforeHit3)).toEqual([POLICY_KEY]);
  });
});
