#!/usr/bin/env node
/**
 * cfbed 可复现端到端功能验收脚本
 *
 * 用法：
 *   node scripts/smoke-test.mjs [--profile cloud]
 *   CFBED_URL=https://img.example.com CFBED_TOKEN=... node scripts/smoke-test.mjs
 *
 * 自动验证：
 *   1. 静态管理页 /、/api.md、/_ui/app.js 及安全响应头（含 media-src CSP）
 *   2. /api/health 与 /api/whoami 鉴权（及错误凭据 401）
 *   3. CLI 上传 PNG 自动转 WebP、上传 GIF、上传 MP4（验证 Range 206 分段播放）与多文件上传
 *   4. SVG 安全隔离头（Content-Security-Policy: sandbox）
 *   5. 路径分组筛选与零数据库分组移动（cfbed mv）
 *   6. 外链控制：单文件禁用 403 / 恢复 200、私有图裸链 403 + 签名外链 200、Referer 白名单校验
 *   7. 短链映射：外部 URL 302 跳转、站内媒体 proxy 直出、禁用 403
 *   8. 统一协作者：创建 cfbu_...、查看解密密钥、重置密钥、u/<name>/ 隔离、越权 403、删除并清空文件
 *   9. 跨网络 CLI 登录状态机（start -> approve -> poll 阅后即焚）与 Python 3 fallback CLI 连通性
 *  10. 统计容量（xx GB / 10 GB）与分组汇总；结束后自动清理所有临时测试数据并还原原策略
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CLI_BIN = path.join(ROOT, 'dist', 'cli.js');
const PY_CLI = path.join(ROOT, 'skills', 'cfbed', 'scripts', 'cfbed.py');

const args = process.argv.slice(2);
const profileIdx = args.indexOf('--profile');
const profileName = profileIdx >= 0 ? args[profileIdx + 1] : undefined;

function cliJson(cmdArgs, extraEnv = {}) {
  const full = [...cmdArgs, '--json'];
  if (profileName && !extraEnv.CFBED_TOKEN) {
    full.unshift('--profile', profileName);
  }
  const out = execFileSync(process.execPath, [CLI_BIN, ...full], {
    cwd: ROOT,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out);
}

function pyCliJson(cmdArgs, extraEnv = {}) {
  const full = [...cmdArgs, '--json'];
  if (profileName && !extraEnv.CFBED_TOKEN) {
    full.unshift('--profile', profileName);
  }
  const out = execFileSync('python3', [PY_CLI, ...full], {
    cwd: ROOT,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out);
}

async function step(name, fn) {
  const t0 = Date.now();
  await fn();
  console.log(`✓ ${name} (${Date.now() - t0}ms)`);
}

async function main() {
  if (!fs.existsSync(CLI_BIN)) {
    throw new Error('Missing dist/cli.js. Run `npm run build` first.');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfbed-smoke-'));
  const createdKeys = [];
  const createdSlugs = [];
  const createdUserIds = [];
  let savedPolicy = null;
  let baseUrl = '';

  const runId = `smoke${Date.now().toString(36)}`;

  try {
    await step('1. 验证身份与健康检查（Node + Python CLI）', async () => {
      const conn = cliJson(['whoami']);
      assert.equal(conn.ok, true);
      assert.equal(conn.role, 'admin', 'Smoke test requires an admin profile');
      baseUrl = String(conn.publicBaseUrl || conn.endpoint).replace(/\/+$/, '');

      const pyConn = pyCliJson(['whoami']);
      assert.equal(pyConn.ok, true);
      assert.equal(pyConn.role, 'admin');

      const health = await fetch(`${baseUrl}/api/health`);
      assert.equal(health.status, 200);
      const hJson = await health.json();
      assert.equal(hJson.ok, true);
      assert.equal(hJson.configured, true);

      const badAuth = await fetch(`${baseUrl}/api/whoami`, {
        headers: { Authorization: 'Bearer wrong-password-check' },
      });
      assert.equal(badAuth.status, 401);
    });

    await step('2. 验证静态资产（管理页 /、/api.md、CSP 头）', async () => {
      const home = await fetch(`${baseUrl}/`);
      assert.equal(home.status, 200);
      const csp = home.headers.get('content-security-policy') || '';
      assert.ok(csp.includes('media-src'), `Expected media-src in CSP, got: ${csp}`);
      const html = await home.text();
      assert.ok(html.includes('cfbed'));

      const docs = await fetch(`${baseUrl}/api.md`);
      assert.equal(docs.status, 200);
      assert.ok((await docs.text()).includes('POST /api/upload'));

      const appJs = await fetch(`${baseUrl}/_ui/app.js`);
      assert.equal(appJs.status, 200);
    });

    savedPolicy = cliJson(['policy', 'get']).policy;

    await step('3. 上传 PNG(--webp)、GIF、MP4(Range 206)、SVG(sandbox) 与多文件上传', async () => {
      const pngPath = path.join(tmpDir, 'sample.png');
      const pngBuf = await sharp({
        create: { width: 64, height: 48, channels: 4, background: { r: 212, g: 84, b: 42, alpha: 1 } },
      }).png().toBuffer();
      fs.writeFileSync(pngPath, pngBuf);

      const upWebp = cliJson(['up', pngPath, '-g', `${runId}-blog`, '--webp', '--flat']);
      assert.equal(upWebp.ok, true);
      assert.equal(upWebp.object.contentType, 'image/webp');
      assert.equal(upWebp.transform.transformed, true);
      createdKeys.push(upWebp.object.key);

      const webpGet = await fetch(upWebp.object.url);
      assert.equal(webpGet.status, 200);
      assert.equal(webpGet.headers.get('content-type'), 'image/webp');

      const gifPath = path.join(tmpDir, 'demo.gif');
      fs.writeFileSync(gifPath, Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'binary'));
      const upGif = cliJson(['up', gifPath, '-g', `${runId}-pr`, '--webp', '--flat']);
      assert.equal(upGif.object.contentType, 'image/gif');
      assert.equal(upGif.transform.transformed, false);
      createdKeys.push(upGif.object.key);

      const mp4Path = path.join(tmpDir, 'demo.mp4');
      const mp4Payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzMP4DEMO');
      fs.writeFileSync(mp4Path, mp4Payload);
      const slugMp4 = `${runId}-mp4`;
      const upMp4 = cliJson(['up', mp4Path, '-g', `${runId}-pr`, '--flat', '--shorten', '--slug', slugMp4]);
      assert.equal(upMp4.object.contentType, 'video/mp4');
      assert.ok(upMp4.shortUrl.endsWith(`/s/${slugMp4}`));
      createdKeys.push(upMp4.object.key);
      createdSlugs.push(slugMp4);

      const rangeRes = await fetch(upMp4.object.url, { headers: { Range: 'bytes=10-19' } });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('content-range'), `bytes 10-19/${mp4Payload.byteLength}`);
      assert.equal(await rangeRes.text(), 'abcdefghij');

      const proxyRes = await fetch(upMp4.shortUrl);
      assert.equal(proxyRes.status, 200);
      assert.equal(proxyRes.headers.get('content-type'), 'video/mp4');

      const svgPath = path.join(tmpDir, 'icon.svg');
      fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>');
      const upSvg = cliJson(['up', svgPath, '-g', `${runId}-blog`, '--flat']);
      createdKeys.push(upSvg.object.key);
      const svgRes = await fetch(upSvg.object.url);
      assert.equal(svgRes.status, 200);
      assert.ok((svgRes.headers.get('content-security-policy') || '').includes('sandbox'));

      // 多文件上传
      const multi = cliJson(['up', pngPath, gifPath, '-g', `${runId}-multi`, '--flat']);
      assert.equal(multi.count, 2);
      for (const item of multi.items) createdKeys.push(item.object.key);
    });

    await step('4. 路径分组筛选与移动分组（cfbed mv）', async () => {
      const listed = cliJson(['ls', '-g', `${runId}-pr`]);
      assert.ok(listed.count >= 2);
      const targetKey = createdKeys[0];
      const moved = cliJson(['mv', targetKey, '--group', `${runId}-moved`]);
      assert.equal(moved.object.group, `${runId}-moved`);
      createdKeys[0] = moved.object.key;
      assert.equal((await fetch(moved.object.url)).status, 200);
    });

    await step('5. 外链控制：禁用/启用、私有与签名外链、Referer 白名单', async () => {
      const testKey = createdKeys[0];
      const testUrl = `${baseUrl}/${testKey}`;

      cliJson(['access', testKey, '--disable']);
      assert.equal((await fetch(testUrl)).status, 403);

      cliJson(['access', testKey, '--enable', '--private']);
      assert.equal((await fetch(testUrl)).status, 403);

      const signed = cliJson(['sign', testKey, '--ttl', '10m']);
      assert.equal((await fetch(signed.url)).status, 200);

      cliJson(['access', testKey, '--public']);
      assert.equal((await fetch(testUrl)).status, 200);

      cliJson(['policy', 'set', '--referers', 'allowed.example.com', '--allow-empty-referer', 'false']);
      assert.equal((await fetch(testUrl)).status, 403, 'Empty referer should be blocked');
      assert.equal((await fetch(testUrl, { headers: { Referer: 'https://evil.example.org/' } })).status, 403, 'Evil referer should be blocked');
      assert.equal((await fetch(testUrl, { headers: { Referer: 'https://allowed.example.com/post' } })).status, 200, 'Allowed referer should pass');

      cliJson([
        'policy',
        'set',
        '--referers',
        (savedPolicy.allowedReferers || []).join(','),
        '--allow-empty-referer',
        String(Boolean(savedPolicy.allowEmptyReferer)),
      ]);
    });

    await step('6. 外部短链重定向与禁用开关', async () => {
      const slug = `${runId}-ext`;
      const created = cliJson(['link', 'create', 'https://cloudflare.com', '--slug', slug, '--note', 'smoke']);
      createdSlugs.push(slug);

      const r1 = await fetch(created.link.shortUrl, { redirect: 'manual' });
      assert.equal(r1.status, 302);
      assert.equal(r1.headers.get('location'), 'https://cloudflare.com/');

      cliJson(['link', 'update', slug, '--disable']);
      assert.equal((await fetch(created.link.shortUrl, { redirect: 'manual' })).status, 403);
    });

    await step('7. 统一协作者：创建、解密查看密钥、重置密钥、目录隔离与清理删除', async () => {
      const created = cliJson(['user', 'create', `Tester ${runId}`, '--username', runId, '--quota', '50']);
      createdUserIds.push(created.user.id);
      assert.ok(created.token.startsWith('cfbu_'));
      assert.equal(created.user.allowedPrefix, `u/${runId}/`);

      // 验证管理员可随时解密查看协作者密钥
      const sec = cliJson(['user', 'secret', created.user.id]);
      assert.equal(sec.token, created.token);

      // 重置密钥后旧密钥失效、新密钥可用
      const rotated = cliJson(['user', 'reset', created.user.id]);
      assert.notEqual(rotated.token, created.token);
      assert.equal((await fetch(`${baseUrl}/api/whoami`, { headers: { Authorization: `Bearer ${created.token}` } })).status, 401);

      const memberToken = rotated.token;
      const memberEnv = { CFBED_URL: baseUrl, CFBED_TOKEN: memberToken };
      const who = cliJson(['whoami'], memberEnv);
      assert.equal(who.role, 'member');
      assert.equal(who.allowedPrefix, `u/${runId}/`);

      // 协作者上传自动落入 u/<runId>/
      const fPng = path.join(tmpDir, 'member.png');
      fs.writeFileSync(fPng, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      const fUp = cliJson(['up', fPng, '--flat'], memberEnv);
      assert.ok(fUp.object.key.startsWith(`u/${runId}/`));

      // 协作者不能访问管理员策略或协作者列表
      assert.equal((await fetch(`${baseUrl}/api/policy`, { headers: { Authorization: `Bearer ${memberToken}` } })).status, 403);
      assert.equal((await fetch(`${baseUrl}/api/users`, { headers: { Authorization: `Bearer ${memberToken}` } })).status, 403);

      // 跨网络 CLI 登录状态机（以该协作者身份批准一次性票据，验证阅后即焚）
      const started = cliJson(['login', baseUrl, '--start']);
      assert.equal(started.status, 'pending');
      const approveRes = await fetch(`${baseUrl}/api/auth/cli/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${memberToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: started.code }),
      });
      assert.equal(approveRes.status, 200);
      const pollRes = await fetch(`${baseUrl}/api/auth/cli/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: started.code, secret: started.secret }),
      });
      assert.equal(pollRes.status, 200);
      const pollJson = await pollRes.json();
      assert.equal(pollJson.status, 'approved');
      assert.equal(pollJson.token, memberToken);
      const secondPoll = await fetch(`${baseUrl}/api/auth/cli/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: started.code, secret: started.secret }),
      });
      assert.equal(secondPoll.status, 404, 'Ticket must be burned on first read');

      // 删除协作者并顺带清空其文件
      const removed = cliJson(['user', 'remove', created.user.id, '--purge-files']);
      createdUserIds.pop();
      assert.equal(removed.purgedFiles, 1);
      assert.equal((await fetch(`${baseUrl}/api/whoami`, { headers: { Authorization: `Bearer ${memberToken}` } })).status, 401);
    });

    await step('8. 容量统计（xx GB / 10 GB）与路径分组汇总', async () => {
      const stats = cliJson(['stats', '--fresh']).stats;
      assert.equal(stats.quotaGb, 10);
      assert.ok(stats.totalObjects >= createdKeys.length);
      assert.ok(stats.groups.some((g) => g.name === `${runId}-pr`));
    });

    console.log(`\n✅ 全部端到端常用功能验收通过！节点: ${baseUrl}`);
  } finally {
    for (const id of createdUserIds) {
      try { cliJson(['user', 'remove', id, '--purge-files']); } catch {}
    }
    for (const slug of createdSlugs) {
      try { cliJson(['link', 'delete', slug]); } catch {}
    }
    if (createdKeys.length > 0) {
      try { cliJson(['rm', ...createdKeys]); } catch {}
    }
    if (savedPolicy) {
      try {
        cliJson([
          'policy',
          'set',
          '--referers',
          (savedPolicy.allowedReferers || []).join(','),
          '--allow-empty-referer',
          String(Boolean(savedPolicy.allowEmptyReferer)),
        ]);
      } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log('🧹 已清理所有临时测试文件、短链与协作者。');
  }
}

main().catch((err) => {
  console.error('\n❌ Smoke test failed:', err.message || err);
  process.exit(1);
});
