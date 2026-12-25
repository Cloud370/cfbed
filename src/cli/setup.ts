import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { deriveSigningSecret, randomToken } from '../shared/signing.js';
import { CliError, upsertProfile, writeFileAtomically } from './config.js';

interface WranglerAccountBlock {
  name?: string;
  account_id?: string;
  routes?: Array<{ pattern?: string; custom_domain?: boolean }>;
  r2_buckets?: Array<{ binding?: string; bucket_name?: string }>;
  vars?: Record<string, string>;
  env?: Record<string, WranglerAccountBlock>;
}

/**
 * 极简安全 JSONC 解析器：正确剥离单行 // 与多行 /* *\/ 注释，不误伤字符串内 URL 的 //。
 */
export function parseJsonc<T = unknown>(source: string): T {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  const cleaned = out.replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(cleaned) as T;
}

function findProjectRoot(startDir = process.cwd()): string {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'wrangler.jsonc'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new CliError(
    'Could not locate wrangler.jsonc. Copy wrangler.jsonc.example to wrangler.jsonc and configure your R2 bucket first.',
    2,
    {
      code: 'CONFIG_MISSING',
      nextCommand: 'cp wrangler.jsonc.example wrangler.jsonc',
    },
  );
}

function dotenvPath(projectRoot: string, account: string): string {
  return account === 'cloud'
    ? path.join(projectRoot, '.env')
    : path.join(projectRoot, `.env.${account}`);
}

function readDotenv(filePath: string): Record<string, string> {
  const values: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return values;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      values[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }
  return values;
}

function writeDotenv(filePath: string, values: Record<string, string>): void {
  const orderedKeys = [
    'ADMIN_TOKEN',
    'VAULT_KEY',
    'SIGNING_SECRET',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
    'CFBED_PUBLIC_BASE_URL',
    'GITHUB_CLIENT_ID',
    'GITHUB_CLIENT_SECRET',
    'GITHUB_ALLOWED_USERS',
  ];
  const extraKeys = Object.keys(values).filter((k) => !orderedKeys.includes(k));
  const lines = [...orderedKeys, ...extraKeys]
    .filter((k) => orderedKeys.slice(0, 6).includes(k) || Boolean(values[k]))
    .map((k) => `${k}=${values[k] ?? ''}`);
  writeFileAtomically(filePath, lines.join('\n') + '\n', 0o600);
}

async function promptSecret(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return '';
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const stdoutWrite = process.stdout.write.bind(process.stdout);
    let muted = false;
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (str: string) => {
      if (!muted) stdoutWrite(str);
    };
    rl.question(label, (answer) => {
      muted = false;
      stdoutWrite('\n');
      rl.close();
      resolve(answer.trim());
    });
    muted = true;
  });
}

function findWranglerBin(projectRoot: string): string {
  const localBin = path.join(projectRoot, 'node_modules', '.bin', 'wrangler');
  if (fs.existsSync(localBin)) return localBin;
  return 'wrangler';
}

const WRANGLER_AUTH_ERROR_RE =
  /not authenticated|CLOUDFLARE_API_TOKEN|wrangler login|Authentication error|auth profile|Not logged in/i;

export function makeCfLoginError(account: string, retryCommand: string): CliError {
  if (account === 'cloud') {
    const loginCommand = 'npx wrangler login';
    const headlessCommand = 'npx wrangler login --device';
    return new CliError(
      [
        '本机尚未登录 Cloudflare。无需去后台手动创建 API Token 或勾选权限，直接用 Wrangler OAuth 一键授权即可：',
        `  本机终端：${loginCommand}`,
        `  SSH / 容器：${headlessCommand}`,
        `授权完成后重新运行：${retryCommand}`,
      ].join('\n'),
      3,
      {
        code: 'CF_LOGIN_REQUIRED',
        loginCommand,
        headlessCommand,
        retryCommand,
      },
    );
  }
  const loginCommand = `npx wrangler auth create ${account}`;
  return new CliError(
    [
      `未检测到 Cloudflare 账号 "${account}" 的 Wrangler OAuth 登录。无需手动配置 API Token 权限，运行以下命令授权：`,
      `  ${loginCommand}`,
      `授权完成后重新运行：${retryCommand}`,
    ].join('\n'),
    3,
    {
      code: 'CF_LOGIN_REQUIRED',
      loginCommand,
      headlessCommand: loginCommand,
      retryCommand,
    },
  );
}

interface WranglerAccountInfo {
  id: string;
  name: string;
}

interface WranglerWhoamiResult {
  loggedIn: boolean;
  viaToken?: boolean;
  authType?: string;
  accounts?: WranglerAccountInfo[];
}

export function checkWranglerAuth(
  projectRoot: string,
  account: string,
  retryCommand: string,
  apiToken?: string,
): WranglerWhoamiResult {
  const effectiveToken = apiToken?.trim() || process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (effectiveToken) {
    return { loggedIn: true, viaToken: true, authType: 'API Token' };
  }
  if (account !== 'cloud') {
    // wrangler whoami 不支持 --profile，命名账号交由后续 Wrangler 调用与错误拦截兜底
    return { loggedIn: true, authType: `OAuth profile (${account})` };
  }

  const bin = findWranglerBin(projectRoot);
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'false';
  env.WRANGLER_HIDE_BANNER = 'true';
  delete env.CI;

  const res = spawnSync(bin, ['whoami', '--json'], {
    cwd: projectRoot,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const raw = (res.stdout || '').trim();
  let parsed: { loggedIn?: boolean; authType?: string; accounts?: WranglerAccountInfo[] } | undefined;
  try {
    const start = raw.indexOf('{');
    if (start >= 0) {
      parsed = JSON.parse(raw.slice(start)) as {
        loggedIn?: boolean;
        authType?: string;
        accounts?: WranglerAccountInfo[];
      };
    }
  } catch {
    parsed = undefined;
  }

  if (res.status !== 0 || parsed?.loggedIn !== true) {
    throw makeCfLoginError(account, retryCommand);
  }

  return {
    loggedIn: true,
    authType: parsed.authType || 'OAuth Token',
    accounts: Array.isArray(parsed.accounts) ? parsed.accounts : undefined,
  };
}

function runWrangler(
  projectRoot: string,
  args: string[],
  account: string,
  secretsToMask: string[],
  accountId?: string,
  apiToken?: string,
  retryCommand = 'npm run setup',
): { stdout: string; stderr: string } {
  const bin = findWranglerBin(projectRoot);
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'false';
  env.WRANGLER_HIDE_BANNER = 'true';
  env.CI = '1';
  if (accountId) env.CLOUDFLARE_ACCOUNT_ID = accountId;
  if (apiToken) env.CLOUDFLARE_API_TOKEN = apiToken;

  const fullArgs = [...args];
  if (args[0] === 'deploy') {
    fullArgs.push('--env', account === 'cloud' ? '' : account);
    fullArgs.push('--profile', account === 'cloud' ? 'default' : account);
  } else if (account !== 'cloud' && !args.includes('--profile')) {
    fullArgs.push('--profile', account);
  }

  const res = spawnSync(bin, fullArgs, {
    cwd: projectRoot,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (res.status !== 0) {
    let msg = (res.stderr || res.stdout || `wrangler exited with ${res.status}`).trim();
    for (const s of secretsToMask) {
      if (s) msg = msg.split(s).join('[hidden]');
    }
    if (!apiToken && !process.env.CLOUDFLARE_API_TOKEN?.trim() && WRANGLER_AUTH_ERROR_RE.test(msg)) {
      throw makeCfLoginError(account, retryCommand);
    }
    throw new CliError(msg, 3);
  }

  return { stdout: res.stdout || '', stderr: res.stderr || '' };
}

function resolveDeployment(projectRoot: string, account: string): {
  name: string;
  accountId?: string;
  bucketName: string;
  customDomainUrl?: string;
} {
  const raw = fs.readFileSync(path.join(projectRoot, 'wrangler.jsonc'), 'utf8');
  const cfg = parseJsonc<WranglerAccountBlock>(raw);
  const block = account === 'cloud' ? cfg : cfg.env?.[account];
  if (!block) {
    throw new CliError(
      `Account "${account}" is not configured in wrangler.jsonc (check env.${account}).`,
      2,
    );
  }
  const bucketName = block.r2_buckets?.[0]?.bucket_name || block.vars?.R2_BUCKET_NAME;
  if (!bucketName) {
    throw new CliError(`Missing r2_buckets[0].bucket_name for account "${account}" in wrangler.jsonc.`, 2);
  }
  const routePattern = block.routes?.find((r) => r.pattern)?.pattern;
  const customDomainUrl = routePattern
    ? `https://${routePattern.replace(/\/\*$/, '').replace(/^https?:\/\//, '')}`
    : block.vars?.PUBLIC_BASE_URL || undefined;

  return {
    name: block.name || 'cfbed',
    accountId: block.account_id || cfg.account_id,
    bucketName,
    customDomainUrl,
  };
}

function ensureR2BucketExists(
  projectRoot: string,
  bucketName: string,
  account: string,
  secretsToMask: string[],
  accountId?: string,
  apiToken?: string,
  retryCommand = 'npm run setup',
): boolean {
  const listRes = runWrangler(
    projectRoot,
    ['r2', 'bucket', 'list'],
    account,
    secretsToMask,
    accountId,
    apiToken,
    retryCommand,
  );
  const existsRe = new RegExp(`^name:\\s+${bucketName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm');
  if (existsRe.test(listRes.stdout)) {
    return false;
  }
  runWrangler(
    projectRoot,
    ['r2', 'bucket', 'create', bucketName, '--update-config', 'false'],
    account,
    secretsToMask,
    accountId,
    apiToken,
    retryCommand,
  );
  return true;
}

function deployWithSecrets(
  projectRoot: string,
  account: string,
  envValues: Record<string, string>,
  deployment: ReturnType<typeof resolveDeployment>,
): string {
  const adminToken = envValues.ADMIN_TOKEN?.trim();
  if (!adminToken) {
    throw new CliError(`Missing ADMIN_TOKEN for account "${account}". Run \`cfbed setup --account ${account}\`.`, 2);
  }

  const secretsPayload: Record<string, string> = {
    ADMIN_TOKEN: adminToken,
  };
  if (envValues.VAULT_KEY?.trim()) {
    secretsPayload.VAULT_KEY = envValues.VAULT_KEY.trim();
  }
  if (envValues.SIGNING_SECRET?.trim()) {
    secretsPayload.SIGNING_SECRET = envValues.SIGNING_SECRET.trim();
  }
  if (envValues.CLOUDFLARE_API_TOKEN?.trim()) {
    secretsPayload.CF_API_TOKEN = envValues.CLOUDFLARE_API_TOKEN.trim();
  }
  if (envValues.GITHUB_CLIENT_ID?.trim()) {
    secretsPayload.GITHUB_CLIENT_ID = envValues.GITHUB_CLIENT_ID.trim();
  }
  if (envValues.GITHUB_CLIENT_SECRET?.trim()) {
    secretsPayload.GITHUB_CLIENT_SECRET = envValues.GITHUB_CLIENT_SECRET.trim();
  }
  if (envValues.GITHUB_ALLOWED_USERS?.trim()) {
    secretsPayload.GITHUB_ALLOWED_USERS = envValues.GITHUB_ALLOWED_USERS.trim();
  }

  const maskList = Object.values(secretsPayload);
  const tmpFile = path.join(
    os.tmpdir(),
    `cfbed-secrets-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`,
  );

  try {
    writeFileAtomically(tmpFile, JSON.stringify(secretsPayload), 0o600);
    const args = ['deploy', '--secrets-file', tmpFile];
    if (deployment.accountId) {
      args.push('--var', `CF_ACCOUNT_ID:${deployment.accountId}`);
    }
    if (envValues.CFBED_PUBLIC_BASE_URL?.trim()) {
      args.push('--var', `PUBLIC_BASE_URL:${envValues.CFBED_PUBLIC_BASE_URL.trim()}`);
    }
    const res = runWrangler(
      projectRoot,
      args,
      account,
      maskList,
      deployment.accountId,
      envValues.CLOUDFLARE_API_TOKEN?.trim() || undefined,
      account === 'cloud' ? 'npm run deploy' : `npm run deploy -- --account ${account}`,
    );
    const combined = `${res.stdout}\n${res.stderr}`;
    const urlMatch = combined.match(/https:\/\/[a-zA-Z0-9.-]+\.workers\.dev/);
    return (
      envValues.CFBED_PUBLIC_BASE_URL?.trim() ||
      deployment.customDomainUrl ||
      urlMatch?.[0] ||
      `https://${deployment.name}.workers.dev`
    );
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
  }
}

export async function runSetupCommand(opts: {
  account: string;
  token?: string;
  publicUrl?: string;
  skipDeploy?: boolean;
  checkOnly?: boolean;
  json?: boolean;
}): Promise<Record<string, unknown>> {
  const projectRoot = findProjectRoot();
  const deployment = resolveDeployment(projectRoot, opts.account);
  const envFile = dotenvPath(projectRoot, opts.account);
  const current = readDotenv(envFile);
  const retryCmd =
    opts.account === 'cloud' ? 'npm run setup' : `npm run setup -- --account ${opts.account}`;

  let resolvedAccountId = deployment.accountId || current.CLOUDFLARE_ACCOUNT_ID || '';
  if (!opts.skipDeploy) {
    const auth = checkWranglerAuth(
      projectRoot,
      opts.account,
      retryCmd,
      current.CLOUDFLARE_API_TOKEN?.trim() || undefined,
    );
    if (!resolvedAccountId && auth.accounts) {
      if (auth.accounts.length === 1) {
        resolvedAccountId = auth.accounts[0]!.id;
      } else if (auth.accounts.length > 1) {
        const list = auth.accounts.map((a) => `${a.name} (${a.id})`).join(', ');
        throw new CliError(
          `当前 Cloudflare 登录包含多个账号，请在 wrangler.jsonc 中填写 "account_id" 后重跑 ${retryCmd}。可选账号：${list}`,
          2,
          { code: 'ACCOUNT_ID_REQUIRED', accounts: auth.accounts },
        );
      }
    }
    if (opts.checkOnly) {
      return {
        ok: true,
        checkOnly: true,
        ready: true,
        account: opts.account,
        worker: deployment.name,
        bucket: deployment.bucketName,
        accountId: resolvedAccountId || null,
        authType: auth.authType || 'OAuth Token',
        hasEnvFile: fs.existsSync(envFile),
        customDomainUrl: deployment.customDomainUrl || null,
      };
    }
  } else if (opts.checkOnly) {
    return {
      ok: true,
      checkOnly: true,
      ready: true,
      account: opts.account,
      worker: deployment.name,
      bucket: deployment.bucketName,
      accountId: resolvedAccountId || null,
      hasEnvFile: fs.existsSync(envFile),
      customDomainUrl: deployment.customDomainUrl || null,
    };
  }

  let adminToken = opts.token?.trim() || '';
  let generatedToken = false;

  if (!adminToken) {
    if (process.stdin.isTTY && !opts.json) {
      const hint = current.ADMIN_TOKEN
        ? '管理员登录密码 ADMIN_TOKEN（回车沿用已保存的值）: '
        : '管理员登录密码 ADMIN_TOKEN（可输入自定义个人密码，直接回车则自动生成）: ';
      adminToken = await promptSecret(hint);
    }
    if (!adminToken) {
      if (current.ADMIN_TOKEN) {
        adminToken = current.ADMIN_TOKEN;
      } else {
        adminToken = randomToken('cfb_', 24);
        generatedToken = true;
      }
    }
  }

  if (/\s/.test(adminToken)) {
    throw new CliError('ADMIN_TOKEN cannot contain whitespace', 2);
  }

  // 自动生成并持久保存独立 VAULT_KEY：允许用户使用自定义好记的 ADMIN_TOKEN 且随时改密码，不影响历史协作者密钥加密与签名
  const vaultKey = current.VAULT_KEY?.trim() || randomToken('cfbv_', 32);
  const generatedVaultKey = !current.VAULT_KEY?.trim();

  const effectiveDeployment = {
    ...deployment,
    accountId: resolvedAccountId || deployment.accountId,
  };

  const envValues: Record<string, string> = {
    ...current,
    ADMIN_TOKEN: adminToken,
    VAULT_KEY: vaultKey,
    SIGNING_SECRET: current.SIGNING_SECRET || '',
    CLOUDFLARE_ACCOUNT_ID: effectiveDeployment.accountId || '',
    CLOUDFLARE_API_TOKEN: current.CLOUDFLARE_API_TOKEN || '',
    CFBED_PUBLIC_BASE_URL:
      opts.publicUrl?.trim().replace(/\/+$/, '') ||
      current.CFBED_PUBLIC_BASE_URL ||
      deployment.customDomainUrl ||
      '',
  };

  let createdBucket = false;
  let deployedUrl = envValues.CFBED_PUBLIC_BASE_URL || `https://${deployment.name}.workers.dev`;

  if (!opts.skipDeploy) {
    createdBucket = ensureR2BucketExists(
      projectRoot,
      deployment.bucketName,
      opts.account,
      [adminToken, vaultKey, envValues.CLOUDFLARE_API_TOKEN || ''],
      effectiveDeployment.accountId,
      envValues.CLOUDFLARE_API_TOKEN || undefined,
      retryCmd,
    );
    deployedUrl = deployWithSecrets(projectRoot, opts.account, envValues, effectiveDeployment);
    if (!envValues.CFBED_PUBLIC_BASE_URL) {
      envValues.CFBED_PUBLIC_BASE_URL = deployedUrl;
    }
  }

  writeDotenv(envFile, envValues);

  const signingSecret = envValues.SIGNING_SECRET?.trim() || (await deriveSigningSecret(vaultKey));

  upsertProfile(
    {
      name: opts.account,
      mode: 'worker',
      endpoint: deployedUrl,
      token: adminToken,
      signingSecret,
      publicBaseUrl: envValues.CFBED_PUBLIC_BASE_URL || deployedUrl,
    },
    opts.account === 'cloud',
  );

  return {
    ok: true,
    account: opts.account,
    worker: deployment.name,
    bucket: deployment.bucketName,
    createdBucket,
    endpoint: deployedUrl,
    envFile: path.basename(envFile),
    profileSaved: opts.account,
    generatedToken,
    generatedVaultKey,
    ...(generatedToken ? { adminToken } : {}),
  };
}

export async function runDeployCommand(opts: { account: string }): Promise<Record<string, unknown>> {
  const projectRoot = findProjectRoot();
  const deployment = resolveDeployment(projectRoot, opts.account);
  const envFile = dotenvPath(projectRoot, opts.account);
  const envValues = readDotenv(envFile);
  const retryCmd =
    opts.account === 'cloud' ? 'npm run deploy' : `npm run deploy -- --account ${opts.account}`;

  checkWranglerAuth(
    projectRoot,
    opts.account,
    retryCmd,
    envValues.CLOUDFLARE_API_TOKEN?.trim() || undefined,
  );

  let generatedVault = false;
  if (!envValues.VAULT_KEY?.trim()) {
    envValues.VAULT_KEY = randomToken('cfbv_', 32);
    writeDotenv(envFile, envValues);
    generatedVault = true;
  }

  const deployedUrl = deployWithSecrets(projectRoot, opts.account, envValues, deployment);
  if (generatedVault && envValues.ADMIN_TOKEN?.trim()) {
    const signingSecret =
      envValues.SIGNING_SECRET?.trim() || (await deriveSigningSecret(envValues.VAULT_KEY!));
    upsertProfile(
      {
        name: opts.account,
        mode: 'worker',
        endpoint: deployedUrl,
        token: envValues.ADMIN_TOKEN.trim(),
        signingSecret,
        publicBaseUrl: envValues.CFBED_PUBLIC_BASE_URL || deployedUrl,
      },
      false,
    );
  }
  return {
    ok: true,
    account: opts.account,
    worker: deployment.name,
    bucket: deployment.bucketName,
    endpoint: deployedUrl,
  };
}
