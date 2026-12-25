export const SERVICE_NAME = 'cfbed';
export const SERVICE_VERSION = '0.2.0';

/**
 * 内部保留前缀：所有策略、短链、协作者与一次性 CLI 授权票据都保存在 R2 此目录下，
 * 禁止公网直接读取，也不允许通过普通对象接口覆盖。
 */
export const INTERNAL_PREFIX = '_cfbed/';
export const POLICY_KEY = '_cfbed/policy.json';
export const LINKS_PREFIX = '_cfbed/links/';
export const USERS_PREFIX = '_cfbed/users/';
export const CLI_AUTH_PREFIX = '_cfbed/cli-auth/';

/**
 * 与静态资产 / API / 短链保留路由冲突的一级路径前缀。
 */
export const RESERVED_ROOT_SEGMENTS = new Set([
  '_cfbed',
  '_ui',
  'api',
  'admin',
  's',
  'api.md',
  'index.html',
  'favicon.ico',
  'favicon.svg',
  '_headers',
  '_redirects',
  'robots.txt',
]);

export const RESERVED_SLUGS = new Set([
  'api',
  'admin',
  's',
  'health',
  'login',
  'logout',
  'upload',
  'stats',
  'policy',
  'links',
  'users',
  'tokens',
]);

/**
 * Cloudflare R2 官方免费层参考额度（按十进制 GB 与官方操作配额计算）。
 */
export const R2_FREE_TIER = {
  storageBytes: 10_000_000_000, // 10 GB / month
  classAOps: 1_000_000,         // 1M writes/lists / month
  classBOps: 10_000_000,        // 10M reads / month
} as const;

export const DEFAULT_SHORT_LINK_PREFIX = '/s/';
export const DEFAULT_CACHE_MAX_AGE = 2_592_000; // 30 days
export const DEFAULT_MEMBER_QUOTA_MB = 1024;    // 协作者默认单人空间软限额 1 GB (1024 MB，0 = 不限)
export const DEFAULT_MEMBER_MAX_LINKS = 500;    // 协作者默认单人短链软上限 500 条 (0 = 禁止, -1 = 不限)
export const MAX_UPLOAD_BYTES = 95 * 1024 * 1024; // 95 MiB streaming via Worker (direct R2 supports up to 5 GiB)
export const STATS_CACHE_TTL_MS = 20_000;
export const CLI_AUTH_TTL_SEC = 600; // 10 分钟一次性终端登录票据
