import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/index.js';
import { CliError } from '../src/cli/config.js';
import { makeCfLoginError } from '../src/cli/setup.js';
import type { WorkerEnv } from '../src/worker/env.js';
import worker from '../src/worker/index.js';
import { invalidatePolicyCache } from '../src/worker/policy.js';
import { invalidateStatsCache } from '../src/worker/stats.js';

interface StoredObj {
  key: string;
  data: Uint8Array;
  etag: string;
  uploaded: Date;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
}

class MemoryR2 {
  private readonly map = new Map<string, StoredObj>();
  private seq = 1;

  private wrap(entry: StoredObj): R2ObjectBody {
    const bytes = entry.data;
    return {
      key: entry.key,
      version: '1',
      size: bytes.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      uploaded: entry.uploaded,
      httpMetadata: entry.httpMetadata ?? {},
      customMetadata: entry.customMetadata ?? {},
      checksums: {} as R2Checksums,
      storageClass: 'Standard',
      writeHttpMetadata() {},
      body: new ReadableStream({
        start(c) {
          c.enqueue(bytes);
          c.close();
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

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Promise<R2Object | null> {
    const existing = this.map.get(key);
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
    if (value === null) bytes = new Uint8Array(0);
    else if (typeof value === 'string') bytes = new TextEncoder().encode(value);
    else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value.slice(0));
    else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    } else if (value instanceof Blob) bytes = new Uint8Array(await value.arrayBuffer());
    else {
      const reader = value.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value: ch } = await reader.read();
        if (done) break;
        const u8 = ch instanceof Uint8Array ? ch : new Uint8Array(ch);
        chunks.push(u8);
        total += u8.byteLength;
      }
      bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
    }
    const entry: StoredObj = {
      key,
      data: bytes,
      etag: `m-${this.seq++}`,
      uploaded: new Date(Date.now() + this.seq * 5),
      httpMetadata: (options?.httpMetadata as R2HTTPMetadata) ?? {},
      customMetadata: options?.customMetadata ? { ...options.customMetadata } : {},
    };
    this.map.set(key, entry);
    return this.wrap(entry);
  }

  async head(key: string): Promise<R2Object | null> {
    const e = this.map.get(key);
    return e ? this.wrap(e) : null;
  }

  async get(key: string): Promise<R2ObjectBody | null> {
    const e = this.map.get(key);
    return e ? this.wrap(e) : null;
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.map.delete(k);
  }

  async list(options?: R2ListOptions): Promise<R2Objects> {
    const prefix = options?.prefix ?? '';
    const keys = [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort();
    return {
      objects: keys.map((k) => this.wrap(this.map.get(k)!)),
      truncated: false,
      delimitedPrefixes: [],
    } as unknown as R2Objects;
  }
}

async function execCliJson(argv: string[]): Promise<Record<string, unknown>> {
  const chunks: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    await runCli([...argv, '--json']);
    return JSON.parse(chunks.join('')) as Record<string, unknown>;
  } finally {
    process.stdout.write = origOut;
  }
}

describe('CLI (Node.js + Python 3 fallback) <-> Worker full HTTP integration', () => {
  const ADMIN_TOKEN = 'IntegrationPass2026!';
  const VAULT_KEY = 'cfbv_integration_vault_key_xyz';
  let server: http.Server;
  let baseUrl = '';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfbed-int-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  const pyCfgPath = path.join(tmpDir, 'py-config.json');
  const sampleMp4 = path.join(tmpDir, 'pr-demo.mp4');
  const samplePng = path.join(tmpDir, 'shot.png');
  const pyScript = path.resolve(process.cwd(), 'skills', 'cfbed', 'scripts', 'cfbed.py');

  beforeAll(async () => {
    invalidatePolicyCache();
    invalidateStatsCache();
    const bucket = new MemoryR2();
    const env: WorkerEnv = {
      BUCKET: bucket as unknown as R2Bucket,
      ADMIN_TOKEN,
      VAULT_KEY,
      ACCOUNT_NAME: 'cloud',
      R2_BUCKET_NAME: 'cfbed-media',
    };

    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyBuf = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const method = req.method || 'GET';
      const request = new Request(`${baseUrl}${req.url || '/'}`, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' || bodyBuf.length === 0 ? undefined : bodyBuf,
      });
      const response = await worker.fetch(request, env);
      res.statusCode = response.status;
      response.headers.forEach((v, k) => res.setHeader(k, v));
      const arr = Buffer.from(await response.arrayBuffer());
      res.end(arr);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    fs.writeFileSync(sampleMp4, Buffer.from('fake-mp4-binary-stream-demo'));
    fs.writeFileSync(samplePng, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    process.env.CFBED_CONFIG = cfgPath;
  });

  afterAll(async () => {
    delete process.env.CFBED_CONFIG;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs login, multi-file upload, mv, access, sign, user management, link, stats, and rm via Node CLI', async () => {
    const loginRes = await execCliJson(['login', baseUrl, '--token', ADMIN_TOKEN, '-p', 'cloud']);
    expect(loginRes.ok).toBe(true);
    expect(loginRes.role).toBe('admin');

    const whoRes = await execCliJson(['whoami']);
    expect(whoRes.ok).toBe(true);
    expect(whoRes.role).toBe('admin');

    // 单文件上传 MP4 并自动生成代理短链
    const upRes = (await execCliJson([
      'up',
      sampleMp4,
      '-g',
      'pr',
      '--shorten',
      '--slug',
      'demo-vid',
    ])) as { ok: boolean; object: { key: string; group: string }; shortUrl: string };
    expect(upRes.ok).toBe(true);
    expect(upRes.object.group).toBe('pr');
    expect(upRes.shortUrl).toBe(`${baseUrl}/s/demo-vid`);

    // 多文件上传
    const multiRes = (await execCliJson(['up', samplePng, sampleMp4, '-g', 'batch', '--flat'])) as {
      ok: boolean;
      count: number;
      items: Array<{ object: { key: string } }>;
    };
    expect(multiRes.ok).toBe(true);
    expect(multiRes.count).toBe(2);

    // 移动分组 pr -> demos
    const mvRes = (await execCliJson(['mv', upRes.object.key, '--group', 'demos'])) as {
      ok: boolean;
      object: { key: string; group: string };
    };
    expect(mvRes.ok).toBe(true);
    expect(mvRes.object.group).toBe('demos');

    // 设为私有并通过 Worker 远程签发（因为 login 未本地保存 VAULT_KEY，自动走 /api/sign 保持 100% 匹配）
    await execCliJson(['access', mvRes.object.key, '--private']);
    expect((await fetch(`${baseUrl}/${mvRes.object.key}`)).status).toBe(403);
    const signRes = (await execCliJson(['sign', mvRes.object.key, '--ttl', '30m'])) as {
      url: string;
      offline: boolean;
    };
    expect(signRes.offline).toBe(false);
    expect((await fetch(signRes.url)).status).toBe(200);

    // 创建协作者 -> 查看解密密钥 -> 重置密钥 -> 删除
    const userRes = (await execCliJson(['user', 'create', 'Bob', '--username', 'bob', '--quota', '100'])) as {
      ok: boolean;
      token: string;
      user: { id: string; allowedPrefix: string };
    };
    expect(userRes.ok).toBe(true);
    expect(userRes.token.startsWith('cfbu_m_')).toBe(true);
    expect(userRes.user.allowedPrefix).toBe('u/bob/');

    const secRes = (await execCliJson(['user', 'secret', userRes.user.id])) as { token: string };
    expect(secRes.token).toBe(userRes.token);

    const rotRes = (await execCliJson(['user', 'reset', userRes.user.id])) as { token: string };
    expect(rotRes.token).not.toBe(userRes.token);

    const rmUser = await execCliJson(['user', 'remove', userRes.user.id]);
    expect(rmUser.ok).toBe(true);

    // 清理文件与短链
    await execCliJson(['rm', mvRes.object.key, ...multiRes.items.map((x) => x.object.key)]);
    await execCliJson(['link', 'delete', 'demo-vid']);
  });

  it('runs non-blocking two-step Device Login and CRUD via zero-dependency Python 3 fallback CLI', async () => {
    const pyExec = async (args: string[]) => {
      const { stdout } = await execFileAsync('python3', [pyScript, ...args, '--json'], {
        env: { ...process.env, CFBED_CONFIG: pyCfgPath },
        encoding: 'utf8',
      });
      return JSON.parse(stdout) as Record<string, unknown>;
    };

    // 1. Python 两步跨网络登录（--start -> 模拟网页确认 -> --complete）
    const started = (await pyExec(['login', baseUrl, '--start', '-p', 'pynode'])) as {
      ok: boolean;
      status: string;
      code: string;
      secret: string;
    };
    expect(started.ok).toBe(true);
    expect(started.status).toBe('pending');

    const pending = await pyExec(['login', baseUrl, '--complete', '--code', started.code, '--secret', started.secret]);
    expect(pending.status).toBe('pending');

    const approve = await fetch(`${baseUrl}/api/auth/cli/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: started.code }),
    });
    expect(approve.status).toBe(200);

    const completed = await pyExec([
      'login',
      baseUrl,
      '--complete',
      '--code',
      started.code,
      '--secret',
      started.secret,
      '-p',
      'pynode',
    ]);
    expect(completed.ok).toBe(true);
    expect(completed.status).toBe('approved');
    expect(fs.statSync(pyCfgPath).mode & 0o777).toBe(0o600);

    // 2. Python whoami + upload + stats + link + rm
    const who = await pyExec(['whoami']);
    expect(who.ok).toBe(true);
    expect(who.role).toBe('admin');

    const up = (await pyExec(['up', samplePng, '-g', 'pygroup', '--flat'])) as {
      ok: boolean;
      object: { key: string; group: string };
    };
    expect(up.ok).toBe(true);
    expect(up.object.group).toBe('pygroup');

    const link = (await pyExec(['link', 'create', 'https://example.com/py', '--slug', 'pydoc'])) as {
      ok: boolean;
      link: { shortUrl: string };
    };
    expect(link.ok).toBe(true);
    expect(link.link.shortUrl).toBe(`${baseUrl}/s/pydoc`);

    const st = (await pyExec(['stats', '--fresh'])) as { ok: boolean; stats: { totalObjects: number } };
    expect(st.ok).toBe(true);
    expect(st.stats.totalObjects).toBeGreaterThanOrEqual(1);

    expect((await pyExec(['rm', up.object.key])).ok).toBe(true);
    expect((await pyExec(['link', 'delete', 'pydoc'])).ok).toBe(true);
  });

  it('emits structured AUTH_REQUIRED and UNAUTHORIZED errors in Node & Python CLIs for lazy auth fallback', async () => {
    const emptyCfg = path.join(tmpDir, 'nonexistent-config.json');

    // 1. Node CLI: no profile -> AUTH_REQUIRED (exitCode 2)
    const prevCfg = process.env.CFBED_CONFIG;
    process.env.CFBED_CONFIG = emptyCfg;
    try {
      await expect(runCli(['ls', '--json'])).rejects.toMatchObject({
        name: 'CliError',
        exitCode: 2,
        details: { code: 'AUTH_REQUIRED' },
      });

      // Node CLI: invalid token -> UNAUTHORIZED + status 401 (exitCode 3)
      process.env.CFBED_URL = baseUrl;
      process.env.CFBED_TOKEN = 'wrong-token-123';
      try {
        await expect(runCli(['ls', '--json'])).rejects.toMatchObject({
          name: 'CliError',
          exitCode: 3,
          details: { status: 401, code: 'UNAUTHORIZED' },
        });
      } finally {
        delete process.env.CFBED_URL;
        delete process.env.CFBED_TOKEN;
      }
    } finally {
      process.env.CFBED_CONFIG = prevCfg;
    }

    // 2. Python CLI: no profile -> JSON stderr contains code=AUTH_REQUIRED
    const pyNoAuth = await execFileAsync('python3', [pyScript, 'ls', '--json'], {
      env: { ...process.env, CFBED_CONFIG: emptyCfg, CFBED_URL: '', CFBED_TOKEN: '' },
      encoding: 'utf8',
    }).then(
      () => null,
      (err: { code?: number; stderr?: string }) => err,
    );
    expect(pyNoAuth?.code).toBe(2);
    const pyNoAuthJson = JSON.parse(pyNoAuth?.stderr || '{}') as Record<string, unknown>;
    expect(pyNoAuthJson.ok).toBe(false);
    expect(pyNoAuthJson.code).toBe('AUTH_REQUIRED');

    // Python CLI: invalid token -> JSON stderr contains code=UNAUTHORIZED, status=401
    const pyBadTok = await execFileAsync('python3', [pyScript, 'ls', '--json'], {
      env: {
        ...process.env,
        CFBED_CONFIG: emptyCfg,
        CFBED_URL: baseUrl,
        CFBED_TOKEN: 'wrong-token-123',
      },
      encoding: 'utf8',
    }).then(
      () => null,
      (err: { code?: number; stderr?: string }) => err,
    );
    expect(pyBadTok?.code).toBe(3);
    const pyBadTokJson = JSON.parse(pyBadTok?.stderr || '{}') as Record<string, unknown>;
    expect(pyBadTokJson.ok).toBe(false);
    expect(pyBadTokJson.code).toBe('UNAUTHORIZED');
    expect(pyBadTokJson.status).toBe(401);

    // 3. Decoupled Cloudflare OAuth login error details (no manual API token nag)
    const cloudErr = makeCfLoginError('cloud', 'npm run setup');
    expect(cloudErr).toBeInstanceOf(CliError);
    expect(cloudErr.exitCode).toBe(3);
    expect(cloudErr.details).toEqual({
      code: 'CF_LOGIN_REQUIRED',
      loginCommand: 'npx wrangler login',
      headlessCommand: 'npx wrangler login --device',
      retryCommand: 'npm run setup',
    });

    const altErr = makeCfLoginError('alt', 'npm run setup -- --account alt');
    expect(altErr.details).toEqual({
      code: 'CF_LOGIN_REQUIRED',
      loginCommand: 'npx wrangler auth create alt',
      headlessCommand: 'npx wrangler auth create alt',
      retryCommand: 'npm run setup -- --account alt',
    });
  });
});
