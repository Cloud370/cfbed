import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deriveSigningSecret, signObjectPath } from '../src/shared/signing.js';
import type { WorkerEnv } from '../src/worker/env.js';
import worker from '../src/worker/index.js';
import { invalidatePolicyCache } from '../src/worker/policy.js';
import { invalidateStatsCache } from '../src/worker/stats.js';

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

  private makeObj(entry: StoredEntry, slice?: Uint8Array): R2ObjectBody {
    const bytes = slice ?? entry.data;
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

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Promise<R2Object | null> {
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
    const entry = this.store.get(key);
    return entry ? this.makeObj(entry) : null;
  }

  async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
    this.getCalls++;
    const entry = this.store.get(key);
    if (!entry) return null;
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
    invalidateStatsCache();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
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
});
