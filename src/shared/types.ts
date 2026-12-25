import { DEFAULT_MEMBER_MAX_LINKS, DEFAULT_MEMBER_QUOTA_MB } from './constants.js';

export type ObjectVisibility = 'public' | 'private';

export type MemberSource = 'token' | 'github';

/**
 * 统一的协作者用户记录（存为 R2 独立小对象 `_cfbed/users/<id>.json`）。
 * 无论是管理员手动创建的密钥用户，还是 GitHub OAuth 授权登录的开发者，都共用同一套极简模型。
 */
export interface MemberRecord {
  id: string;
  source: MemberSource;
  /** 规范化用户名，决定专属路径 `u/<username>/` */
  username: string;
  /** 展示名称（如 GitHub 显示名或朋友昵称） */
  displayName?: string;
  githubId?: string;
  avatarUrl?: string;
  /** 个人令牌 `cfbu_<id>.<secret>` 的 SHA-256 哈希，用于 O(1) 鉴权 */
  tokenHash: string;
  /** 由 VAULT_KEY 做 AES-256-GCM 加密的密文，方便管理员在后台随时查看与复制 */
  encryptedToken?: string;
  /** 强制隔离路径前缀，默认 `u/<username>/` */
  allowedPrefix: string;
  disabled: boolean;
  /** 可选单人覆盖软限额（MB），未设置时继承全局 policy.memberQuotaMb */
  quotaMb?: number;
  createdAt: string;
  lastActiveAt: string;
}

export interface PolicyConfig {
  version: 2;
  /** 全局公开外链总开关 */
  publicAccess: boolean;
  /** 允许加载资源的 Referer 域名白名单；空数组表示不限制 */
  allowedReferers: string[];
  /** 是否允许空 Referer（浏览器直接访问/Markdown/CLI） */
  allowEmptyReferer: boolean;
  /** 私有目录/分组前缀列表（必须携带有效签名访问），默认 ["private/"] */
  privatePrefixes: string[];
  /** 公开对象的 Cache-Control max-age（秒） */
  cacheMaxAge: number;
  /** 管理员默认上传分组（例如 "" 或 "blog"） */
  defaultGroup: string;
  /** 可选自定义公网访问域名（如 https://img.example.com），空则使用当前请求域名 */
  publicBaseUrl: string;
  /** 短链路径前缀，默认 "/s/" */
  shortLinkPrefix: string;
  /** 是否允许通过 GitHub OAuth 登录协作（需同时配置 GITHUB_CLIENT_ID / SECRET） */
  githubLoginEnabled: boolean;
  /** 协作者默认空间软限额（MB），0 表示不限制 */
  memberQuotaMb: number;
  /** 协作者默认短链条数软上限，0 表示禁止协作者建短链，-1 表示不限制 */
  memberMaxLinks: number;
  updatedAt: string;
}

export type ShortLinkTargetType = 'url' | 'image';
export type ShortLinkMode = 'redirect' | 'proxy';

export interface ShortLinkRecord {
  slug: string;
  target: string;
  targetType: ShortLinkTargetType;
  mode: ShortLinkMode;
  statusCode: 301 | 302 | 307 | 308;
  expiresAt?: string;
  disabled?: boolean;
  note?: string;
  owner: string;
  /** 不可变归属 ID（管理员为 "admin"，协作者为 memberId），防止删除重名后继承前任短链 */
  ownerId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ObjectItem {
  key: string;
  group: string;
  size: number;
  etag: string;
  contentType: string;
  uploaded: string;
  visibility: ObjectVisibility;
  effectiveVisibility: ObjectVisibility;
  disabled: boolean;
  owner: string;
  originalName?: string;
  url: string;
  markdown: string;
}

export interface GroupSummary {
  name: string;
  prefix: string;
  count: number;
  bytes: number;
  isPrivate: boolean;
}

export interface CloudflareAnalyticsSummary {
  monthStart: string;
  classAOps: number;
  classBOps: number;
  storageBytes: number;
  objectCount: number;
  classAPercent: number;
  classBPercent: number;
  storagePercent: number;
}

export interface BucketStats {
  totalObjects: number;
  totalBytes: number;
  totalLinks: number;
  quotaBytes: number;
  usedPercent: number;
  usedGb: number;
  quotaGb: number;
  /** 若当前为受限协作者且启用了单人软限额，返回该限额（字节），0 表示不限 */
  memberQuotaBytes?: number;
  groups: GroupSummary[];
  byExtension: Array<{ ext: string; count: number; bytes: number }>;
  truncated: boolean;
  generatedAt: string;
  analytics?: CloudflareAnalyticsSummary;
}

/**
 * 精简后的双角色身份模型：只有管理员（admin）与协作者（member）。
 */
export interface AuthActor {
  role: 'admin' | 'member';
  /** 唯一标识：管理员为账号名，协作者为 `u:<username>` */
  name: string;
  displayName?: string;
  memberId?: string;
  source?: MemberSource;
  avatarUrl?: string;
  /** 协作者强制隔离前缀，如 `u/alice/`；管理员无限制 */
  allowedPrefix?: string;
  /** 协作者空间软限额（MB，0=不限） */
  quotaMb?: number;
  /** 协作者短链软上限（0=禁止，-1=不限） */
  maxLinks?: number;
}

export function createDefaultPolicy(nowIso = new Date().toISOString()): PolicyConfig {
  return {
    version: 2,
    publicAccess: true,
    allowedReferers: [],
    allowEmptyReferer: true,
    privatePrefixes: ['private/'],
    cacheMaxAge: 2_592_000,
    defaultGroup: '',
    publicBaseUrl: '',
    shortLinkPrefix: '/s/',
    githubLoginEnabled: true,
    memberQuotaMb: DEFAULT_MEMBER_QUOTA_MB,
    memberMaxLinks: DEFAULT_MEMBER_MAX_LINKS,
    updatedAt: nowIso,
  };
}
