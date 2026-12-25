import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface R2DirectConfig {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint?: string;
}

export interface CliProfile {
  name: string;
  mode: 'worker' | 'r2';
  endpoint?: string;
  token?: string;
  signingSecret?: string;
  publicBaseUrl?: string;
  defaultGroup?: string;
  r2?: R2DirectConfig;
  cfApiToken?: string;
  updatedAt?: string;
}

export interface CliConfigFile {
  version: 1;
  defaultProfile?: string;
  profiles: Record<string, CliProfile>;
}

export class CliError extends Error {
  constructor(
    message: string,
    public readonly exitCode = 1,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

export function getConfigPath(): string {
  if (process.env.CFBED_CONFIG && process.env.CFBED_CONFIG.trim()) {
    return path.resolve(process.env.CFBED_CONFIG.trim());
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? xdg : path.join(os.homedir(), '.config');
  return path.join(base, 'cfbed', 'config.json');
}

export function writeFileAtomically(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(tempPath, 'wx', mode);
    fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {}
    throw err;
  }
}

export function loadConfig(): CliConfigFile {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) {
    return { version: 1, profiles: {} };
  }
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CliConfigFile>;
    return {
      version: 1,
      defaultProfile: parsed.defaultProfile,
      profiles: parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {},
    };
  } catch (err) {
    throw new CliError(`Failed to read config at ${configPath}: ${(err as Error).message}`, 2);
  }
}

export function saveConfig(config: CliConfigFile): void {
  const configPath = getConfigPath();
  writeFileAtomically(configPath, JSON.stringify(config, null, 2) + '\n', 0o600);
}

export function upsertProfile(profile: CliProfile, setDefault = false): CliConfigFile {
  const config = loadConfig();
  config.profiles[profile.name] = {
    ...profile,
    updatedAt: new Date().toISOString(),
  };
  if (setDefault || !config.defaultProfile || Object.keys(config.profiles).length === 1) {
    config.defaultProfile = profile.name;
  }
  saveConfig(config);
  return config;
}

export function resolveActiveProfile(requestedName?: string): CliProfile {
  // 允许纯环境变量零配置文件调用（方便 CI / AI 沙盒）
  const envUrl = process.env.CFBED_URL?.trim();
  const envToken = process.env.CFBED_TOKEN?.trim();
  if (!requestedName && !process.env.CFBED_PROFILE && envUrl && envToken) {
    return {
      name: 'env',
      mode: 'worker',
      endpoint: envUrl.replace(/\/+$/, ''),
      token: envToken,
      signingSecret: process.env.CFBED_SIGNING_SECRET?.trim() || undefined,
      publicBaseUrl: process.env.CFBED_PUBLIC_URL?.trim() || undefined,
      defaultGroup: process.env.CFBED_GROUP?.trim() || undefined,
    };
  }

  const config = loadConfig();
  const targetName =
    requestedName?.trim() || process.env.CFBED_PROFILE?.trim() || config.defaultProfile;

  if (!targetName) {
    throw new CliError(
      'Not logged in (no cfbed profile configured). Run `cfbed login <url>` (or set CFBED_URL + CFBED_TOKEN).',
      2,
      { code: 'AUTH_REQUIRED' },
    );
  }

  const profile = config.profiles[targetName];
  if (!profile) {
    const names = Object.keys(config.profiles);
    const hint = names.length ? ` Available profiles: ${names.join(', ')}` : '';
    throw new CliError(`Profile "${targetName}" not found.${hint}`, 2, {
      code: names.length === 0 ? 'AUTH_REQUIRED' : 'PROFILE_NOT_FOUND',
    });
  }

  return profile;
}

export function maskSecret(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.length <= 8) return '****';
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

export function redactProfile(profile: CliProfile): Record<string, unknown> {
  return {
    name: profile.name,
    mode: profile.mode,
    endpoint: profile.endpoint || null,
    token: maskSecret(profile.token) || null,
    signingSecret: maskSecret(profile.signingSecret) || null,
    publicBaseUrl: profile.publicBaseUrl || null,
    defaultGroup: profile.defaultGroup || null,
    r2: profile.r2
      ? {
          accountId: profile.r2.accountId,
          bucket: profile.r2.bucket,
          accessKeyId: maskSecret(profile.r2.accessKeyId),
          secretAccessKey: maskSecret(profile.r2.secretAccessKey),
          endpoint: profile.r2.endpoint || `https://${profile.r2.accountId}.r2.cloudflarestorage.com`,
        }
      : null,
    cfApiToken: maskSecret(profile.cfApiToken) || null,
    updatedAt: profile.updatedAt || null,
  };
}
