import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SERVICE_VERSION } from '../shared/constants.js';
import type { ObjectVisibility, PolicyConfig, ShortLinkMode } from '../shared/types.js';
import { detectMimeType, extensionFromMime } from '../shared/validation.js';
import { CfbedBackend } from './backend.js';
import {
  CliError,
  getConfigPath,
  loadConfig,
  redactProfile,
  resolveActiveProfile,
  saveConfig,
  upsertProfile,
  type CliProfile,
} from './config.js';
import { maybeTransformImage } from './image.js';
import { pollCliAuth, startCliAuth, WorkerApiClient } from './worker-client.js';

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

export interface CliRuntimeOptions {
  extraCommands?: Record<
    string,
    (positionals: string[], flags: ParsedArgs['flags'], asJson: boolean) => Promise<void>
  >;
  extraHelpLines?: string;
  extraCommandHelp?: Record<string, string>;
}

const VALUE_FLAGS = new Set([
  'profile',
  'p',
  'via',
  'group',
  'g',
  'prefix',
  'key',
  'k',
  'ext',
  'filename',
  'quality',
  'q',
  'max-width',
  'max-height',
  'format',
  'f',
  'slug',
  'limit',
  'n',
  'cursor',
  'search',
  'ttl',
  'to',
  'mode',
  'status',
  'note',
  'referers',
  'allow-empty-referer',
  'private-prefixes',
  'public-access',
  'cache-max-age',
  'default-group',
  'public-url',
  'short-prefix',
  'github-login',
  'member-quota-mb',
  'member-max-links',
  'url',
  'token',
  'password',
  'signing-secret',
  'account',
  'account-id',
  'bucket',
  'r2-key',
  'r2-secret',
  'r2-endpoint',
  'cf-api-token',
  'code',
  'secret',
  'timeout',
  'username',
  'quota',
  'name',
]);

function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  let i = 0;
  let stopFlags = false;

  const setFlag = (name: string, value: string | boolean) => {
    const existing = flags[name];
    if (existing === undefined) {
      flags[name] = value;
    } else if (Array.isArray(existing)) {
      existing.push(String(value));
    } else {
      flags[name] = [String(existing), String(value)];
    }
  };

  while (i < argv.length) {
    const arg = argv[i]!;
    if (stopFlags) {
      positionals.push(arg);
      i++;
      continue;
    }
    if (arg === '--') {
      stopFlags = true;
      i++;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        const name = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        setFlag(name, val);
        i++;
      } else {
        const name = arg.slice(2);
        if (VALUE_FLAGS.has(name) && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) {
          setFlag(name, argv[i + 1]!);
          i += 2;
        } else {
          setFlag(name, true);
          i++;
        }
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length === 2) {
      const short = arg.slice(1);
      if (VALUE_FLAGS.has(short) && i + 1 < argv.length) {
        setFlag(short, argv[i + 1]!);
        i += 2;
      } else {
        setFlag(short, true);
        i++;
      }
      continue;
    }
    positionals.push(arg);
    i++;
  }

  return { positionals, flags };
}

export function getString(flags: ParsedArgs['flags'], ...names: string[]): string | undefined {
  for (const name of names) {
    const val = flags[name];
    if (typeof val === 'string') return val;
    if (Array.isArray(val) && val.length > 0) return val[val.length - 1];
  }
  return undefined;
}

export function getBool(flags: ParsedArgs['flags'], ...names: string[]): boolean {
  for (const name of names) {
    const val = flags[name];
    if (val === true) return true;
    if (typeof val === 'string') {
      return val === '1' || val.toLowerCase() === 'true' || val.toLowerCase() === 'yes';
    }
  }
  return false;
}

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const low = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(low)) return true;
  if (['0', 'false', 'no', 'off'].includes(low)) return false;
  throw new CliError(`Expected boolean (true/false), got "${raw}"`, 2);
}

function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

function formatMiB(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function normalizeEndpointUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new CliError(`Invalid URL: "${raw}". Example: https://img.example.com`, 2);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliError('Endpoint URL must start with http:// or https://', 2);
  }
  return parsed.origin;
}

function deriveProfileName(endpointUrl: string, requested?: string): string {
  if (requested && /^[a-zA-Z0-9._-]{1,40}$/.test(requested.trim())) {
    return requested.trim();
  }
  const host = new URL(endpointUrl).hostname
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .slice(0, 32);
  return host || 'default';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readStdinBuffer(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function loadInputAsset(
  source: string | undefined,
  flags: ParsedArgs['flags'],
): Promise<{ data: Uint8Array; filename: string; contentType: string }> {
  const useStdin = getBool(flags, 'stdin') || source === '-';
  if (useStdin) {
    const data = await readStdinBuffer();
    if (data.byteLength === 0) throw new CliError('No data received from stdin', 2);
    const ext = getString(flags, 'ext') || 'png';
    const filename = getString(flags, 'filename') || `stdin.${ext.replace(/^\./, '')}`;
    return { data, filename, contentType: detectMimeType(filename) };
  }

  if (!source) {
    throw new CliError('Missing input file, URL, or "-" for stdin. See `cfbed up --help`.', 2);
  }

  if (/^https?:\/\//i.test(source)) {
    let res: Response;
    try {
      res = await fetch(source);
    } catch (err) {
      throw new CliError(`Failed to download ${source}: ${(err as Error).message}`, 3);
    }
    if (!res.ok) {
      throw new CliError(`Download failed (${res.status}) for ${source}`, 3);
    }
    const arr = new Uint8Array(await res.arrayBuffer());
    const contentType = res.headers.get('content-type')?.split(';')[0]?.trim() || '';
    const urlPath = new URL(source).pathname;
    const base = path.basename(urlPath) || `remote.${extensionFromMime(contentType)}`;
    const filename =
      getString(flags, 'filename') ||
      (base.includes('.') ? base : `${base}.${extensionFromMime(contentType)}`);
    return {
      data: arr,
      filename,
      contentType: contentType || detectMimeType(filename),
    };
  }

  const filePath = path.resolve(source);
  if (!fs.existsSync(filePath)) {
    throw new CliError(`File not found: ${filePath}`, 2);
  }
  const buf = fs.readFileSync(filePath);
  const filename = getString(flags, 'filename') || path.basename(filePath);
  return {
    data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    filename,
    contentType: detectMimeType(filename),
  };
}

export function printJson(data: unknown): void {
  process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

function formatSnippet(obj: { url: string; contentType: string; key: string }, format: string): string {
  const isVideo = obj.contentType.startsWith('video/');
  const label = obj.key.split('/').pop() || obj.key;
  switch (format) {
    case 'url':
      return obj.url;
    case 'markdown':
    case 'md':
      return isVideo
        ? `<video src="${obj.url}" controls playsinline></video>`
        : `![${label}](${obj.url})`;
    case 'html':
      return isVideo
        ? `<video src="${obj.url}" controls playsinline></video>`
        : `<img src="${obj.url}" alt="${label}" />`;
    default:
      return obj.url;
  }
}

function buildRootHelp(extraHelpLines?: string): string {
  const extraBlock = extraHelpLines ? `${extraHelpLines.trimEnd()}\n` : '';
  return `cfbed v${SERVICE_VERSION} — 极简 Cloudflare R2 图床、短链映射与 AI CLI

用法:
  cfbed <command> [options]

核心命令:
  login <url>               一键登录并保存本机凭据（支持跨网络浏览器/GitHub 授权、AI 两步模式或 --token 直填）
  whoami                    验证当前配置连通性与身份权限（AI 推荐优先运行此命令）
  up, upload <file...>      上传单个或多个图片/GIF/MP4（支持压缩转 WebP、分组、URL/管道、顺手生成短链）
  ls, list                  按分组或前缀列举文件
  rm, delete <key...>       删除一个或多个文件
  mv <key>                  移动文件到其他路径分组或重命名
  access <key>              单文件外链开关（--public / --private / --disable / --enable）
  sign <key>                生成带过期时间的临时签名外链
  link, ln <subcommand>     短链映射（create / list / get / update / delete）
  stats                     查看容量配额与路径分组统计
  policy <get|set>          外链防盗链与协作者配额策略（仅管理员）
  user <subcommand>         协作者管理（list / create / secret / reset / disable / enable / remove，仅管理员）
  profile <subcommand>      本地多账户管理（add / list / use / show / remove / test）
${extraBlock}
全局选项:
  -p, --profile <name>      指定使用的本地账户配置（默认取 CFBED_PROFILE 或默认配置）
  --via <worker|r2>         临时切换传输方式（worker 网关 / r2 纯客户端 S3 直连）
  --json                    输出严格 JSON，方便脚本与 AI 直接解析
  -h, --help                显示命令帮助

提示: 运行 \`cfbed <command> --help\` 查看具体子命令参数与示例。
`;
}

const COMMAND_HELP: Record<string, string> = {
  login: `用法: cfbed login <url> [options]

支持本机、SSH/VPS、容器和 AI 对话等多种环境，完全不依赖 127.0.0.1 回调：

方式 1 — 直接使用密码或协作者密钥登录（最快）:
  cfbed login https://img.example.com --token '<密码或密钥>' [-p <profileName>] [--json]

方式 2 — 交互式跨网络浏览器 / GitHub 登录:
  cfbed login https://img.example.com [-p <profileName>] [--timeout 300]

方式 3 — 非阻塞两步模式（适合 AI 助手引导）:
  cfbed login https://img.example.com --start --json
  # 让用户在任意浏览器打开 loginUrl 完成登录授权后执行:
  cfbed login https://img.example.com --complete --code <code> --secret <secret> [--json]`,

  upload: `用法: cfbed up <file1|url|-> [file2 ...] [options]

选项:
  -g, --group <name>        归入路径分组（如 blog、ai、private，零数据库分组）
  --prefix <dir/>           自定义路径前缀（优先级高于 --group）
  -k, --key <path>          显式指定完整对象 Key（仅单文件）
  --flat                    不自动拼接 YYYY-MM 子目录
  --private                 标记为私有（需临时签名外链访问）
  --webp / --avif           上传前本地转码压缩（自动跳过 SVG/GIF/视频）
  -q, --quality <1-100>     压缩质量（默认 82）
  --max-width <px>          限制最大宽度（等比缩放不放大）
  --shorten                 上传后顺手生成 /s/<slug> 短链
  --slug <slug>             搭配 --shorten 自定义短码（仅单文件）
  --stdin --ext <ext>       从标准输入管道读取并上传
  -f, --format <fmt>        输出格式: url | markdown | html | json
  --json                    输出完整 JSON 详情

示例:
  cfbed up ./shot.png -g blog --webp --json
  cfbed up ./a.png ./b.png -g blog -f markdown
  cat pic.png | cfbed up - --ext png -g ai -f markdown`,

  list: `用法: cfbed ls [options]

选项:
  -g, --group <name>        按路径分组筛选（blog / private / u/alice / default）
  --prefix <dir/>           按精确路径前缀筛选
  --search <keyword>        按路径、原文件名或上传者过滤
  -n, --limit <num>         每页数量（默认 50，最大 200）
  --cursor <token>          翻页游标
  --json                    输出 JSON`,

  delete: `用法: cfbed rm <key...> [--json]

删除一个或多个对象并驱逐边缘缓存。`,

  mv: `用法: cfbed mv <key> (--group <newGroup> | --to <newKey>) [--json]

将文件移动到新的路径分组或重命名（零数据库搬迁）。`,

  access: `用法: cfbed access <key> [options]

选项:
  --public                  设为公开外链
  --private                 设为私有（需要签名访问）
  --disable                 禁用该文件外链（返回 403）
  --enable                  恢复外链访问
  --json                    输出 JSON`,

  sign: `用法: cfbed sign <key> [--ttl 1h] [--remote] [--json]

为私有或受控文件生成临时签名链接。`,

  link: `用法: cfbed link <create|list|get|update|delete> [args]

子命令:
  create <url|key> [--slug s] [--ttl 7d] [--mode proxy|redirect] [--note "..."]
  list [--search keyword]
  get <slug>
  update <slug> [--to ...] [--ttl 7d|none] [--disable|--enable] [--note "..."]
  delete <slug>

示例:
  cfbed link create https://github.com/org/repo --slug repo --note "项目仓库"
  cfbed link create blog/2026-12/demo.mp4 --slug demo`,

  policy: `用法: cfbed policy <get|set> [options]

set 选项:
  --referers <a.com,*.b.com>   设置 Referer 白名单（传 "" 清空不限制）
  --allow-empty-referer <bool> 是否允许空 Referer（true/false）
  --private-prefixes <p1,p2>   设置私有目录前缀（如 private/,secret/）
  --public-access <bool>       全局公开外链总开关（true/false）
  --cache-max-age <sec>        公开资源缓存秒数
  --default-group <name>       默认上传分组
  --public-url <https://...>   自定义公网外链域名
  --github-login <bool>        是否允许 GitHub OAuth 协作登录
  --member-quota-mb <mb>       协作者默认空间软限额 MB（0=不限）
  --member-max-links <num>     协作者默认短链软上限（0=关闭，-1=不限）`,

  user: `用法: cfbed user <list|create|secret|reset|disable|enable|remove> [args]

子命令（仅管理员）:
  list
  create <displayName> [--username alice] [--quota 1024]
  secret <userId>              解密并查看协作者密钥与一键登录命令
  reset <userId>               重置协作者密钥，旧令牌立即失效
  disable <userId>
  enable <userId>
  remove <userId> [--purge-files]`,

  stats: `用法: cfbed stats [--fresh] [--json]

显示已用容量、文件总数、短链数及各路径分组占用明细。`,

  profile: `用法: cfbed profile <add|list|use|show|remove|test> [args]

子命令:
  add <name> --url <workerUrl> --token <token> [--default] [--default-group blog]
  add <name> --mode r2 --account-id <id> --bucket <name> --r2-key <ak> --r2-secret <sk> --public-url <url> [--signing-secret <secret>]
  list
  use <name>
  show [name]
  remove <name>
  test [name]`,

  whoami: `用法: cfbed whoami [-p <profile>] [--via worker|r2] [--json]

检查当前配置是否连通，并显示身份角色（admin / member）、专属目录与公网地址。`,
};

async function verifyAndSaveWorkerLogin(
  endpointUrl: string,
  token: string,
  requestedProfile?: string,
): Promise<{
  profileName: string;
  info: Awaited<ReturnType<WorkerApiClient['whoami']>>;
}> {
  const client = new WorkerApiClient(endpointUrl, token);
  const info = await client.whoami();
  if (!info.actor || (info.actor.role !== 'admin' && info.actor.role !== 'member')) {
    throw new CliError('Invalid /api/whoami response from target endpoint.', 3);
  }
  const profileName = deriveProfileName(endpointUrl, requestedProfile);
  upsertProfile(
    {
      name: profileName,
      mode: 'worker',
      endpoint: endpointUrl,
      token,
      publicBaseUrl: info.publicBaseUrl || endpointUrl,
    },
    true,
  );
  return { profileName, info };
}

async function handleLoginCommand(args: string[], flags: ParsedArgs['flags'], asJson: boolean) {
  const rawUrl = args[0] || getString(flags, 'url');
  if (!rawUrl) {
    throw new CliError('Usage: cfbed login <url> [--token <pass>] [--start | --complete --code <c> --secret <s>]', 2);
  }
  const endpointUrl = normalizeEndpointUrl(rawUrl);
  const requestedProfile = getString(flags, 'profile', 'p', 'name');
  const directToken = getString(flags, 'token', 'password');

  // 方式 1：直接填入管理员密码或协作者密钥
  if (directToken) {
    const { profileName, info } = await verifyAndSaveWorkerLogin(
      endpointUrl,
      directToken.trim(),
      requestedProfile,
    );
    if (asJson) {
      printJson({
        ok: true,
        status: 'logged_in',
        profile: profileName,
        url: info.publicBaseUrl || endpointUrl,
        role: info.actor.role,
        name: info.actor.name,
        displayName: info.actor.displayName || info.actor.name,
        allowedPrefix: info.actor.allowedPrefix || null,
        configPath: getConfigPath(),
      });
    } else {
      console.log(`登录成功！已保存默认配置 "${profileName}" (${getConfigPath()})`);
      console.log(
        `  身份: ${info.actor.displayName || info.actor.name} (${info.actor.role})${info.actor.allowedPrefix ? `  目录: ${info.actor.allowedPrefix}` : ''}`,
      );
      console.log(`  地址: ${info.publicBaseUrl || endpointUrl}`);
    }
    return;
  }

  // 方式 3a：AI / 远程终端非阻塞第一步（仅签发一次性票据并输出登录链接）
  if (getBool(flags, 'start')) {
    const started = await startCliAuth(endpointUrl, os.hostname().slice(0, 48));
    const nextCommand = `cfbed login ${endpointUrl} --complete --code ${started.code} --secret ${started.secret}${requestedProfile ? ` -p ${requestedProfile}` : ''} --json`;
    if (asJson) {
      printJson({
        ok: true,
        status: 'pending',
        url: endpointUrl,
        code: started.code,
        secret: started.secret,
        loginUrl: started.loginUrl,
        githubOAuth: started.githubOAuth,
        expiresAt: started.expiresAt,
        nextCommand,
      });
    } else {
      console.log(`请在任意设备浏览器打开以下链接完成登录并点击确认授权:\n  ${started.loginUrl}`);
      console.log(`\n授权完成后运行:\n  ${nextCommand}`);
    }
    return;
  }

  // 方式 3b：AI / 远程终端非阻塞第二步（轮询一次并落盘）
  if (getBool(flags, 'complete')) {
    const code = getString(flags, 'code');
    const secret = getString(flags, 'secret');
    if (!code || !secret) {
      throw new CliError('Usage: cfbed login <url> --complete --code <code> --secret <secret>', 2);
    }
    const polled = await pollCliAuth(endpointUrl, code, secret);
    if (polled.status === 'pending') {
      if (asJson) {
        printJson({ ok: true, status: 'pending', expiresAt: polled.expiresAt });
      } else {
        console.log('尚未完成网页授权，请在浏览器确认后再重试。');
      }
      return;
    }
    const { profileName, info } = await verifyAndSaveWorkerLogin(
      endpointUrl,
      polled.token,
      requestedProfile,
    );
    if (asJson) {
      printJson({
        ok: true,
        status: 'approved',
        profile: profileName,
        url: info.publicBaseUrl || endpointUrl,
        role: info.actor.role,
        name: info.actor.name,
        displayName: info.actor.displayName || info.actor.name,
        allowedPrefix: info.actor.allowedPrefix || null,
        configPath: getConfigPath(),
      });
    } else {
      console.log(`授权成功！已保存默认配置 "${profileName}" (${getConfigPath()})`);
      console.log(
        `  身份: ${info.actor.displayName || info.actor.name} (${info.actor.role})${info.actor.allowedPrefix ? `  目录: ${info.actor.allowedPrefix}` : ''}`,
      );
    }
    return;
  }

  // 方式 2：交互式跨网络轮询登录（支持本机、SSH、VPS、容器）
  const started = await startCliAuth(endpointUrl, os.hostname().slice(0, 48));
  const timeoutSecRaw = Number(getString(flags, 'timeout') || 300);
  const timeoutMs = Math.max(15, Math.min(600, Number.isFinite(timeoutSecRaw) ? timeoutSecRaw : 300)) * 1000;

  if (!asJson) {
    console.error('请在任意设备浏览器打开以下链接，登录并点击「确认授权终端」:');
    console.error(`  ${started.loginUrl}`);
    console.error(`\n(已有密码/密钥？也可直接运行: cfbed login ${endpointUrl} --token '<密码或密钥>')`);
    console.error('正在等待网页端确认…');
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(2000);
    const polled = await pollCliAuth(endpointUrl, started.code, started.secret);
    if (polled.status === 'approved') {
      const { profileName, info } = await verifyAndSaveWorkerLogin(
        endpointUrl,
        polled.token,
        requestedProfile,
      );
      if (asJson) {
        printJson({
          ok: true,
          status: 'approved',
          profile: profileName,
          url: info.publicBaseUrl || endpointUrl,
          role: info.actor.role,
          name: info.actor.name,
          displayName: info.actor.displayName || info.actor.name,
          allowedPrefix: info.actor.allowedPrefix || null,
          configPath: getConfigPath(),
        });
      } else {
        console.log(`登录成功！已保存默认配置 "${profileName}" (${getConfigPath()})`);
        console.log(
          `  身份: ${info.actor.displayName || info.actor.name} (${info.actor.role})${info.actor.allowedPrefix ? `  目录: ${info.actor.allowedPrefix}` : ''}`,
        );
      }
      return;
    }
  }

  throw new CliError('登录超时，未收到网页端授权确认，请重试。', 3);
}

async function handleProfileCommand(args: string[], flags: ParsedArgs['flags'], asJson: boolean) {
  const sub = args[0];
  if (!sub || getBool(flags, 'help', 'h')) {
    process.stdout.write(COMMAND_HELP.profile + '\n');
    return;
  }

  if (sub === 'list' || sub === 'ls') {
    const cfg = loadConfig();
    const list = Object.values(cfg.profiles).map((p) => ({
      ...redactProfile(p),
      isDefault: p.name === cfg.defaultProfile,
    }));
    if (asJson) {
      printJson({ ok: true, configPath: getConfigPath(), defaultProfile: cfg.defaultProfile || null, profiles: list });
      return;
    }
    if (list.length === 0) {
      console.log('尚未配置任何本地账户。可运行 `cfbed login <url>` 或 `cfbed setup`。');
      return;
    }
    for (const p of Object.values(cfg.profiles)) {
      const mark = p.name === cfg.defaultProfile ? '*' : ' ';
      console.log(`${mark} ${p.name}  [${p.mode}]  ${p.endpoint || p.publicBaseUrl || '-'}`);
    }
    return;
  }

  if (sub === 'add' || sub === 'set') {
    const name = args[1]?.trim();
    if (!name || !/^[a-zA-Z0-9._-]{1,40}$/.test(name)) {
      throw new CliError('Invalid profile name. Example: `cfbed profile add blog --url https://... --token ...`', 2);
    }
    const existing = loadConfig().profiles[name];
    const modeRaw = getString(flags, 'mode');
    const mode: 'worker' | 'r2' =
      modeRaw === 'r2' || modeRaw === 'worker' ? modeRaw : existing?.mode ?? 'worker';

    const endpoint = getString(flags, 'url')?.replace(/\/+$/, '') ?? existing?.endpoint;
    const token = getString(flags, 'token', 'password') ?? existing?.token;
    const signingSecret = getString(flags, 'signing-secret') ?? existing?.signingSecret;
    const publicBaseUrl = getString(flags, 'public-url')?.replace(/\/+$/, '') ?? existing?.publicBaseUrl;
    const defaultGroup = getString(flags, 'default-group', 'group', 'g') ?? existing?.defaultGroup;
    const cfApiToken = getString(flags, 'cf-api-token') ?? existing?.cfApiToken;

    const accountId = getString(flags, 'account-id') ?? existing?.r2?.accountId;
    const bucket = getString(flags, 'bucket') ?? existing?.r2?.bucket;
    const accessKeyId = getString(flags, 'r2-key') ?? existing?.r2?.accessKeyId;
    const secretAccessKey = getString(flags, 'r2-secret') ?? existing?.r2?.secretAccessKey;
    const r2Endpoint = getString(flags, 'r2-endpoint') ?? existing?.r2?.endpoint;

    const r2 =
      accountId && bucket && accessKeyId && secretAccessKey
        ? { accountId, bucket, accessKeyId, secretAccessKey, endpoint: r2Endpoint }
        : existing?.r2;

    if (mode === 'worker' && (!endpoint || !token)) {
      throw new CliError('Worker mode requires --url <workerUrl> and --token <accessToken>.', 2);
    }
    if (mode === 'r2' && !r2) {
      throw new CliError(
        'Direct R2 mode requires --account-id, --bucket, --r2-key, and --r2-secret.',
        2,
      );
    }

    const profile: CliProfile = {
      name,
      mode,
      ...(endpoint ? { endpoint } : {}),
      ...(token ? { token } : {}),
      ...(signingSecret ? { signingSecret } : {}),
      ...(publicBaseUrl ? { publicBaseUrl } : {}),
      ...(defaultGroup ? { defaultGroup } : {}),
      ...(r2 ? { r2 } : {}),
      ...(cfApiToken ? { cfApiToken } : {}),
    };

    const updated = upsertProfile(profile, getBool(flags, 'default'));
    const out = {
      ok: true,
      profile: redactProfile(profile),
      isDefault: updated.defaultProfile === name,
      configPath: getConfigPath(),
    };
    if (asJson) printJson(out);
    else console.log(`已保存配置 "${name}" (${mode})${out.isDefault ? ' [默认]' : ''}`);
    return;
  }

  if (sub === 'use') {
    const name = args[1]?.trim();
    if (!name) throw new CliError('Usage: cfbed profile use <name>', 2);
    const cfg = loadConfig();
    if (!cfg.profiles[name]) {
      throw new CliError(`Profile "${name}" does not exist.`, 2);
    }
    cfg.defaultProfile = name;
    saveConfig(cfg);
    if (asJson) printJson({ ok: true, defaultProfile: name });
    else console.log(`已切换默认账户为 "${name}"`);
    return;
  }

  if (sub === 'show') {
    const profile = resolveActiveProfile(args[1]);
    const redacted = redactProfile(profile);
    if (asJson) printJson({ ok: true, profile: redacted });
    else console.log(JSON.stringify(redacted, null, 2));
    return;
  }

  if (sub === 'remove' || sub === 'rm') {
    const name = args[1]?.trim();
    if (!name) throw new CliError('Usage: cfbed profile remove <name>', 2);
    const cfg = loadConfig();
    if (!cfg.profiles[name]) {
      throw new CliError(`Profile "${name}" does not exist.`, 2);
    }
    delete cfg.profiles[name];
    if (cfg.defaultProfile === name) {
      cfg.defaultProfile = Object.keys(cfg.profiles)[0];
    }
    saveConfig(cfg);
    if (asJson) printJson({ ok: true, removed: name, defaultProfile: cfg.defaultProfile || null });
    else console.log(`已移除账户配置 "${name}"`);
    return;
  }

  if (sub === 'test') {
    const profile = resolveActiveProfile(args[1] || getString(flags, 'profile', 'p'));
    const backend = new CfbedBackend(profile, getString(flags, 'via'));
    const res = await backend.testConnection();
    if (asJson) printJson({ ok: true, profile: profile.name, ...res });
    else {
      const prefixNote = res.allowedPrefix ? `  prefix=${res.allowedPrefix}` : '';
      console.log(
        `连接正常 [${res.transport}]  profile=${profile.name}  role=${res.role ?? 'r2-direct'}${prefixNote}  url=${res.publicBaseUrl ?? res.endpoint ?? '-'}`,
      );
    }
    return;
  }

  throw new CliError(`Unknown profile subcommand: "${sub}". Run \`cfbed profile --help\`.`, 2);
}

export async function runCli(argv: string[], options?: CliRuntimeOptions): Promise<void> {
  const { positionals, flags } = parseArgv(argv);
  const asJson = getBool(flags, 'json');
  const cmd = positionals[0];
  const commandHelp: Record<string, string> = {
    ...COMMAND_HELP,
    ...(options?.extraCommandHelp ?? {}),
  };

  if (getBool(flags, 'version', 'v') && !cmd) {
    if (asJson) printJson({ version: SERVICE_VERSION });
    else console.log(SERVICE_VERSION);
    return;
  }

  if (!cmd || cmd === 'help' || (getBool(flags, 'help', 'h') && !cmd)) {
    const topic = cmd === 'help' ? positionals[1] : undefined;
    const normalizedTopic =
      topic === 'up'
        ? 'upload'
        : topic === 'ls'
          ? 'list'
          : topic === 'rm'
            ? 'delete'
            : topic === 'ln'
              ? 'link'
              : topic === 'users'
                ? 'user'
                : topic;
    if (normalizedTopic && commandHelp[normalizedTopic]) {
      process.stdout.write(commandHelp[normalizedTopic] + '\n');
    } else {
      process.stdout.write(buildRootHelp(options?.extraHelpLines));
    }
    return;
  }

  const canonical =
    cmd === 'up'
      ? 'upload'
      : cmd === 'ls'
        ? 'list'
        : cmd === 'rm'
          ? 'delete'
          : cmd === 'ln'
            ? 'link'
            : cmd === 'users'
              ? 'user'
              : cmd;

  if (getBool(flags, 'help', 'h') && commandHelp[canonical]) {
    process.stdout.write(commandHelp[canonical] + '\n');
    return;
  }

  if (canonical === 'login') {
    await handleLoginCommand(positionals.slice(1), flags, asJson);
    return;
  }

  if (canonical === 'profile') {
    await handleProfileCommand(positionals.slice(1), flags, asJson);
    return;
  }

  if (canonical === 'whoami') {
    await handleProfileCommand(['test', ...positionals.slice(1)], flags, asJson);
    return;
  }

  const extraHandler = options?.extraCommands?.[canonical];
  if (extraHandler) {
    await extraHandler(positionals.slice(1), flags, asJson);
    return;
  }

  const profile = resolveActiveProfile(getString(flags, 'profile', 'p'));
  const backend = new CfbedBackend(profile, getString(flags, 'via'));

  switch (canonical) {
    case 'upload': {
      const sources = getBool(flags, 'stdin') ? ['-'] : positionals.slice(1);
      if (sources.length === 0) {
        throw new CliError('Missing input file, URL, or "-" for stdin. See `cfbed up --help`.', 2);
      }
      const explicitKey = getString(flags, 'key', 'k');
      const slug = getString(flags, 'slug');
      if (sources.length > 1 && (explicitKey || slug)) {
        throw new CliError('Cannot use --key or --slug when uploading multiple files.', 2);
      }

      const formatFlag = getBool(flags, 'webp')
        ? 'webp'
        : getBool(flags, 'avif')
          ? 'avif'
          : undefined;
      const qualityRaw = getString(flags, 'quality', 'q');
      const maxWidthRaw = getString(flags, 'max-width');
      const maxHeightRaw = getString(flags, 'max-height');
      const visibility: ObjectVisibility = getBool(flags, 'private') ? 'private' : 'public';
      const shorten = getBool(flags, 'shorten') || Boolean(slug);
      const outFmt = getString(flags, 'format', 'f');

      const results: Array<{
        object: Awaited<ReturnType<CfbedBackend['upload']>>['object'];
        shortUrl?: string;
        slug?: string;
        transform: { transformed: boolean; originalBytes: number; finalBytes: number };
      }> = [];

      for (const source of sources) {
        const input = await loadInputAsset(source, flags);
        const prepared = await maybeTransformImage(input, {
          format: formatFlag,
          quality: qualityRaw ? Number(qualityRaw) : undefined,
          maxWidth: maxWidthRaw ? Number(maxWidthRaw) : undefined,
          maxHeight: maxHeightRaw ? Number(maxHeightRaw) : undefined,
        });
        const res = await backend.upload({
          data: prepared.data,
          filename: prepared.filename,
          contentType: prepared.contentType,
          key: explicitKey,
          group: getString(flags, 'group', 'g'),
          prefix: getString(flags, 'prefix'),
          flat: getBool(flags, 'flat'),
          visibility,
          shorten,
          slug,
        });
        results.push({
          object: res.object,
          ...(res.shortUrl ? { shortUrl: res.shortUrl, slug: res.slug } : {}),
          transform: {
            transformed: prepared.transformed,
            originalBytes: prepared.originalBytes,
            finalBytes: prepared.finalBytes,
          },
        });
      }

      if (asJson || outFmt === 'json') {
        if (results.length === 1) {
          const single = results[0]!;
          printJson({
            ok: true,
            transport: backend.transport,
            object: single.object,
            ...(single.shortUrl ? { shortUrl: single.shortUrl, slug: single.slug } : {}),
            transform: single.transform,
          });
        } else {
          printJson({
            ok: true,
            transport: backend.transport,
            count: results.length,
            items: results,
          });
        }
        return;
      }

      if (outFmt) {
        for (const r of results) {
          console.log(formatSnippet(r.object, outFmt));
        }
        return;
      }

      for (const r of results) {
        console.log(r.object.url);
        if (r.shortUrl) console.log(`短链: ${r.shortUrl}`);
        const savedNote = r.transform.transformed
          ? ` (压缩 ${formatBytes(r.transform.originalBytes)} -> ${formatBytes(r.transform.finalBytes)})`
          : '';
        console.error(
          `key=${r.object.key}  group=${r.object.group}  size=${formatBytes(r.object.size)}${savedNote}`,
        );
      }
      return;
    }

    case 'list': {
      const limitRaw = getString(flags, 'limit', 'n');
      const res = await backend.list({
        group: getString(flags, 'group', 'g'),
        prefix: getString(flags, 'prefix'),
        q: getString(flags, 'search', 'q'),
        limit: limitRaw ? Number(limitRaw) : 50,
        cursor: getString(flags, 'cursor'),
      });
      if (asJson) {
        printJson({ ok: true, count: res.items.length, nextCursor: res.nextCursor, items: res.items });
        return;
      }
      if (res.items.length === 0) {
        if (res.nextCursor) {
          console.log('(当前页无匹配结果)');
          console.error(`下一页: --cursor ${res.nextCursor}`);
        } else {
          console.log('(无文件)');
        }
        return;
      }
      for (const item of res.items) {
        const flagsLabel = [
          item.effectiveVisibility === 'private' ? '私有' : '公开',
          item.disabled ? '已禁用' : '',
        ]
          .filter(Boolean)
          .join(',');
        console.log(
          `${item.key}  ${formatBytes(item.size).padStart(9)}  [${flagsLabel}]  ${item.url}`,
        );
      }
      if (res.nextCursor) {
        console.error(`下一页: --cursor ${res.nextCursor}`);
      }
      return;
    }

    case 'delete': {
      const keys = positionals.slice(1);
      if (keys.length === 0) {
        throw new CliError('Usage: cfbed rm <key...>', 2);
      }
      const res = await backend.deleteObjects(keys);
      if (asJson) printJson({ ok: true, ...res });
      else console.log(`已删除 ${res.count} 个文件: ${res.deleted.join(', ')}`);
      return;
    }

    case 'mv': {
      const key = positionals[1];
      const moveToGroup = getString(flags, 'group', 'g');
      const moveToKey = getString(flags, 'to');
      if (!key || (!moveToGroup && !moveToKey)) {
        throw new CliError('Usage: cfbed mv <key> (--group <group> | --to <newKey>)', 2);
      }
      const res = await backend.patchObject(key, { moveToGroup, moveToKey });
      if (asJson) printJson({ ok: true, ...res });
      else console.log(`${key} -> ${res.object.key}\n${res.object.url}`);
      return;
    }

    case 'access': {
      const key = positionals[1];
      if (!key) throw new CliError('Usage: cfbed access <key> [--public|--private] [--disable|--enable]', 2);
      const patch: { visibility?: ObjectVisibility; disabled?: boolean } = {};
      if (getBool(flags, 'public')) patch.visibility = 'public';
      if (getBool(flags, 'private')) patch.visibility = 'private';
      if (getBool(flags, 'disable')) patch.disabled = true;
      if (getBool(flags, 'enable')) patch.disabled = false;
      if (patch.visibility === undefined && patch.disabled === undefined) {
        throw new CliError('Specify at least one of --public, --private, --disable, --enable.', 2);
      }
      const res = await backend.patchObject(key, patch);
      if (asJson) printJson({ ok: true, object: res.object });
      else {
        console.log(
          `${res.object.key}  visibility=${res.object.effectiveVisibility}  disabled=${res.object.disabled}`,
        );
      }
      return;
    }

    case 'sign': {
      const key = positionals[1];
      if (!key) throw new CliError('Usage: cfbed sign <key> [--ttl 1h]', 2);
      const ttl = getString(flags, 'ttl') || '1h';
      const res = await backend.sign(key, ttl, getBool(flags, 'remote'));
      if (asJson) printJson({ ok: true, ...res });
      else {
        console.log(res.url);
        console.error(`expires=${res.expiresAt}  mode=${res.offline ? 'offline' : 'remote'}`);
      }
      return;
    }

    case 'stats': {
      const stats = await backend.getStats(getBool(flags, 'fresh'));
      if (asJson) {
        printJson({ ok: true, stats });
        return;
      }
      if (stats.memberQuotaBytes !== undefined) {
        const quotaLabel =
          stats.memberQuotaBytes > 0
            ? `${formatMiB(stats.totalBytes)} / ${formatMiB(stats.memberQuotaBytes)} (${stats.usedPercent}%)`
            : `${formatMiB(stats.totalBytes)} (不限)`;
        console.log(`个人空间: ${quotaLabel}  文件: ${stats.totalObjects}  短链: ${stats.totalLinks}`);
      } else {
        console.log(
          `容量: ${stats.usedGb.toFixed(2)} GB / ${stats.quotaGb} GB (${stats.usedPercent}%)  文件: ${stats.totalObjects}  短链: ${stats.totalLinks}`,
        );
      }
      if (stats.groups.length > 0) {
        console.log('\n路径分组:');
        for (const g of stats.groups) {
          console.log(
            `  ${g.name.padEnd(20)} ${String(g.count).padStart(5)} 个   ${formatBytes(g.bytes).padStart(10)}${g.isPrivate ? '  [私有]' : ''}`,
          );
        }
      }
      if (stats.analytics) {
        console.log(
          `\n本月 R2 操作: Class A ${stats.analytics.classAOps} (${stats.analytics.classAPercent}%)  Class B ${stats.analytics.classBOps} (${stats.analytics.classBPercent}%)`,
        );
      }
      return;
    }

    case 'policy': {
      const sub = positionals[1] || 'get';
      if (sub === 'get') {
        const policy = await backend.getPolicy();
        if (asJson) printJson({ ok: true, policy });
        else console.log(JSON.stringify(policy, null, 2));
        return;
      }
      if (sub === 'set') {
        const patch: Partial<PolicyConfig> = {};
        const refRaw = getString(flags, 'referers');
        if (refRaw !== undefined) {
          patch.allowedReferers = refRaw.trim()
            ? refRaw.split(',').map((s) => s.trim()).filter(Boolean)
            : [];
        }
        const allowEmpty = parseOptionalBool(getString(flags, 'allow-empty-referer'));
        if (allowEmpty !== undefined) patch.allowEmptyReferer = allowEmpty;

        const privRaw = getString(flags, 'private-prefixes');
        if (privRaw !== undefined) {
          patch.privatePrefixes = privRaw.trim()
            ? privRaw.split(',').map((s) => s.trim()).filter(Boolean)
            : [];
        }
        const pubAccess = parseOptionalBool(getString(flags, 'public-access'));
        if (pubAccess !== undefined) patch.publicAccess = pubAccess;

        const maxAge = getString(flags, 'cache-max-age');
        if (maxAge !== undefined) patch.cacheMaxAge = Number(maxAge);

        const defGroup = getString(flags, 'default-group');
        if (defGroup !== undefined) patch.defaultGroup = defGroup;

        const pubUrl = getString(flags, 'public-url');
        if (pubUrl !== undefined) patch.publicBaseUrl = pubUrl;

        const shortPrefix = getString(flags, 'short-prefix');
        if (shortPrefix !== undefined) patch.shortLinkPrefix = shortPrefix;

        const ghLogin = parseOptionalBool(getString(flags, 'github-login'));
        if (ghLogin !== undefined) patch.githubLoginEnabled = ghLogin;

        const memberQuota = getString(flags, 'member-quota-mb');
        if (memberQuota !== undefined) patch.memberQuotaMb = Number(memberQuota);

        const memberLinks = getString(flags, 'member-max-links');
        if (memberLinks !== undefined) patch.memberMaxLinks = Number(memberLinks);

        const updated = await backend.updatePolicy(patch);
        if (asJson) printJson({ ok: true, policy: updated });
        else console.log(JSON.stringify(updated, null, 2));
        return;
      }
      throw new CliError(`Unknown policy subcommand "${sub}". Use get or set.`, 2);
    }

    case 'link': {
      const sub = positionals[1];
      if (!sub || sub === 'list' || sub === 'ls') {
        const items = await backend.listLinks(getString(flags, 'search', 'q'));
        if (asJson) {
          printJson({ ok: true, count: items.length, items });
          return;
        }
        if (items.length === 0) {
          console.log('(无短链)');
          return;
        }
        for (const l of items) {
          const state = l.disabled ? '禁用' : l.expiresAt && Date.parse(l.expiresAt) < Date.now() ? '过期' : '正常';
          console.log(`${l.shortUrl}  ->  ${l.target}  [${state} · ${l.owner}]${l.note ? `  # ${l.note}` : ''}`);
        }
        return;
      }
      if (sub === 'create' || sub === 'add') {
        const target = positionals[2];
        if (!target) throw new CliError('Usage: cfbed link create <url|key> [--slug s] [--ttl 7d] [--note "..."]', 2);
        const modeRaw = getString(flags, 'mode');
        const mode: ShortLinkMode | undefined =
          modeRaw === 'proxy' || modeRaw === 'redirect' ? modeRaw : undefined;
        const statusRaw = getString(flags, 'status');
        const statusNum = statusRaw ? Number(statusRaw) : undefined;
        const statusCode =
          statusNum === 301 || statusNum === 302 || statusNum === 307 || statusNum === 308
            ? statusNum
            : undefined;
        const link = await backend.createLink({
          target,
          slug: getString(flags, 'slug'),
          mode,
          statusCode,
          ttl: getString(flags, 'ttl'),
          note: getString(flags, 'note'),
        });
        if (asJson) printJson({ ok: true, link });
        else {
          console.log(link.shortUrl);
          console.error(`target=${link.target}  type=${link.targetType}  mode=${link.mode}`);
        }
        return;
      }
      if (sub === 'get') {
        const slug = positionals[2];
        if (!slug) throw new CliError('Usage: cfbed link get <slug>', 2);
        const items = await backend.listLinks();
        const found = items.find((i) => i.slug === slug);
        if (!found) throw new CliError(`Short link "${slug}" not found`, 3);
        if (asJson) printJson({ ok: true, link: found });
        else console.log(JSON.stringify(found, null, 2));
        return;
      }
      if (sub === 'update' || sub === 'set') {
        const slug = positionals[2];
        if (!slug) throw new CliError('Usage: cfbed link update <slug> [--to ...] [--disable|--enable]', 2);
        const ttlRaw = getString(flags, 'ttl');
        const modeRaw = getString(flags, 'mode');
        const link = await backend.updateLink(slug, {
          target: getString(flags, 'to', 'url'),
          mode: modeRaw === 'proxy' || modeRaw === 'redirect' ? modeRaw : undefined,
          ttl: ttlRaw === 'none' ? null : ttlRaw,
          disabled: getBool(flags, 'disable') ? true : getBool(flags, 'enable') ? false : undefined,
          note: getString(flags, 'note'),
        });
        if (asJson) printJson({ ok: true, link });
        else console.log(`${link.shortUrl} -> ${link.target}  disabled=${Boolean(link.disabled)}`);
        return;
      }
      if (sub === 'delete' || sub === 'rm') {
        const slug = positionals[2];
        if (!slug) throw new CliError('Usage: cfbed link delete <slug>', 2);
        const res = await backend.deleteLink(slug);
        if (asJson) printJson({ ok: true, ...res });
        else console.log(`已删除短链: ${res.deleted}`);
        return;
      }
      throw new CliError(`Unknown link subcommand "${sub}". See \`cfbed link --help\`.`, 2);
    }

    case 'user': {
      const sub = positionals[1] || 'list';
      if (sub === 'list' || sub === 'ls') {
        const res = await backend.listUsers();
        if (asJson) {
          printJson(res);
          return;
        }
        if (res.users.length === 0) {
          console.log('(无协作者)');
          return;
        }
        for (const u of res.users) {
          const quotaStr = u.effectiveQuotaMb > 0 ? `${u.effectiveQuotaMb}MB` : '不限';
          console.log(
            `${u.id.padEnd(14)} ${u.displayName.padEnd(14)} [${u.source}]  ${u.allowedPrefix.padEnd(18)} ${String(u.objectCount).padStart(4)} 个  ${formatMiB(u.totalBytes).padStart(8)} / ${quotaStr}  ${u.disabled ? '[已禁用]' : '[正常]'}`,
          );
        }
        return;
      }
      if (sub === 'create' || sub === 'add') {
        const displayName = positionals[2];
        if (!displayName) {
          throw new CliError('Usage: cfbed user create <displayName> [--username alice] [--quota 1024]', 2);
        }
        const quotaRaw = getString(flags, 'quota');
        const res = await backend.createUser({
          displayName,
          username: getString(flags, 'username'),
          quotaMb: quotaRaw !== undefined ? Number(quotaRaw) : undefined,
        });
        if (asJson) {
          printJson(res);
          return;
        }
        const siteUrl = profile.publicBaseUrl || profile.endpoint || '';
        console.log(`已创建协作者 (${res.user.displayName}):`);
        console.log(`  ID:     ${res.user.id}`);
        console.log(`  目录:   ${res.user.allowedPrefix}`);
        console.log(`  密钥:   ${res.token}`);
        if (siteUrl) {
          console.log(`  登录:   cfbed login ${siteUrl} --token '${res.token}'`);
        }
        return;
      }
      if (sub === 'secret') {
        const id = positionals[2];
        if (!id) throw new CliError('Usage: cfbed user secret <userId>', 2);
        const res = await backend.getUserSecret(id);
        if (asJson) {
          printJson(res);
          return;
        }
        const siteUrl = profile.publicBaseUrl || profile.endpoint || '';
        console.log(`协作者密钥 (${res.displayName} · ${res.allowedPrefix}):`);
        console.log(`  密钥:   ${res.token}`);
        if (siteUrl) {
          console.log(`  登录:   cfbed login ${siteUrl} --token '${res.token}'`);
        }
        return;
      }
      if (sub === 'reset' || sub === 'rotate') {
        const id = positionals[2];
        if (!id) throw new CliError('Usage: cfbed user reset <userId>', 2);
        const res = await backend.rotateUserSecret(id);
        if (asJson) {
          printJson(res);
          return;
        }
        console.log(`已重置密钥 (${res.user.displayName})，旧令牌已作废:`);
        console.log(`  新密钥: ${res.token}`);
        return;
      }
      if (sub === 'disable' || sub === 'enable') {
        const id = positionals[2];
        if (!id) throw new CliError(`Usage: cfbed user ${sub} <userId>`, 2);
        const res = await backend.updateUser(id, { disabled: sub === 'disable' });
        if (asJson) printJson(res);
        else console.log(`协作者 ${id} 已${sub === 'disable' ? '禁用' : '启用'}`);
        return;
      }
      if (sub === 'remove' || sub === 'delete' || sub === 'rm') {
        const id = positionals[2];
        if (!id) throw new CliError('Usage: cfbed user remove <userId> [--purge-files]', 2);
        const res = await backend.deleteUser(id, getBool(flags, 'purge-files'));
        if (asJson) printJson(res);
        else console.log(`已删除协作者 ${res.deleted}${res.purgedFiles ? `，并清理 ${res.purgedFiles} 个文件` : ''}`);
        return;
      }
      throw new CliError(`Unknown user subcommand "${sub}". See \`cfbed user --help\`.`, 2);
    }

    default:
      throw new CliError(`Unknown command "${cmd}". Run \`cfbed --help\` for usage.`, 2);
  }
}

export function runMainEntry(options?: CliRuntimeOptions): void {
  runCli(process.argv.slice(2), options).catch((err: unknown) => {
    const asJson = process.argv.includes('--json');
    const code = err instanceof CliError ? err.exitCode : 1;
    const message = err instanceof Error ? err.message : String(err);
    if (asJson) {
      const extra =
        err instanceof CliError && err.details && typeof err.details === 'object'
          ? (err.details as Record<string, unknown>)
          : {};
      process.stderr.write(
        JSON.stringify({ ok: false, error: message, exitCode: code, ...extra }) + '\n',
      );
    } else {
      process.stderr.write(`error: ${message}\n`);
    }
    process.exitCode = code;
  });
}
