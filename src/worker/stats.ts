import {
  INTERNAL_PREFIX,
  LINKS_PREFIX,
  R2_FREE_TIER,
  STATS_CACHE_TTL_MS,
} from '../shared/constants.js';
import type {
  AuthActor,
  BucketStats,
  CloudflareAnalyticsSummary,
  GroupSummary,
  PolicyConfig,
} from '../shared/types.js';
import {
  extractExtension,
  extractGroupFromKey,
  isKeyInPrivatePrefix,
} from '../shared/validation.js';
import type { WorkerEnv } from './env.js';
import { countLinksByActor } from './links.js';

/**
 * 轻量空间占用计算：仅扫描单个协作者目录前缀，不读取短链，避免上传路径被短链数量拖慢。
 * 传入 `stopAboveBytes` 时，一旦累计超过该阈值立即停止后续 R2 LIST 翻页。
 */
export async function computePrefixBytes(
  bucket: R2Bucket,
  prefix: string,
  stopAboveBytes?: number,
): Promise<number> {
  const hasStop = typeof stopAboveBytes === 'number' && Number.isFinite(stopAboveBytes);
  if (hasStop && stopAboveBytes < 0) {
    return 0;
  }
  let total = 0;
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const listed = await bucket.list({ prefix, limit: 1000, cursor });
    for (const obj of listed.objects) {
      if (!obj.key.startsWith(INTERNAL_PREFIX)) {
        total += obj.size;
        if (hasStop && total > stopAboveBytes) {
          return total;
        }
      }
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return total;
}

export interface BucketSummary {
  totalObjects: number;
  totalBytes: number;
  quotaBytes: number;
  usedPercent: number;
  usedGb: number;
  quotaGb: number;
  memberQuotaBytes?: number;
  groups: GroupSummary[];
  truncated: boolean;
  generatedAt: string;
}

/**
 * 从已列举的媒体对象列表中提取侧栏所需的轻量分组与容量摘要，
 * 与 BucketStats 字段保持一致（省略 totalLinks / byExtension / analytics）。
 */
export function summarizeListedObjects(
  objects: ReadonlyArray<{ key: string; size: number }>,
  policy: PolicyConfig,
  actor?: AuthActor,
  truncated = false,
): BucketSummary {
  const isMember = Boolean(actor && actor.role === 'member');
  const memberQuotaMb = isMember ? (actor?.quotaMb ?? policy.memberQuotaMb) : 0;

  let totalObjects = 0;
  let totalBytes = 0;
  const groupMap = new Map<string, GroupSummary>();

  for (const obj of objects) {
    if (obj.key.startsWith(INTERNAL_PREFIX)) continue;
    totalObjects++;
    totalBytes += obj.size;

    const groupName = extractGroupFromKey(obj.key);
    const groupPrefix = groupName === 'default' ? '' : `${groupName}/`;
    let grp = groupMap.get(groupName);
    if (!grp) {
      grp = {
        name: groupName,
        prefix: groupPrefix,
        count: 0,
        bytes: 0,
        isPrivate: groupPrefix ? isKeyInPrivatePrefix(groupPrefix, policy.privatePrefixes) : false,
      };
      groupMap.set(groupName, grp);
    }
    grp.count++;
    grp.bytes += obj.size;
  }

  const groups = [...groupMap.values()].sort((a, b) => {
    if (a.name === 'default') return 1;
    if (b.name === 'default') return -1;
    return b.count - a.count || a.name.localeCompare(b.name);
  });

  const memberQuotaBytes = isMember && memberQuotaMb > 0 ? memberQuotaMb * 1024 * 1024 : 0;
  const quotaBytes = memberQuotaBytes > 0 ? memberQuotaBytes : R2_FREE_TIER.storageBytes;
  const usedPercent = Number(((totalBytes / quotaBytes) * 100).toFixed(2));
  const usedGb = Number((totalBytes / 1_000_000_000).toFixed(3));
  const quotaGb = Number((quotaBytes / 1_000_000_000).toFixed(1));

  return {
    totalObjects,
    totalBytes,
    quotaBytes,
    usedPercent,
    usedGb,
    quotaGb,
    ...(isMember ? { memberQuotaBytes } : {}),
    groups,
    truncated,
    generatedAt: new Date().toISOString(),
  };
}

interface StatsCacheEntry {
  bucket: R2Bucket;
  scopeKey: string;
  stats: BucketStats;
  expiresAt: number;
}

const MAX_STATS_CACHE_ENTRIES = 16;
const statsCache = new Map<string, StatsCacheEntry>();
let mediaCacheEpoch = 0;
let statsEpoch = 0;

export function getMediaCacheEpoch(): number {
  return mediaCacheEpoch;
}

export function getCacheEpoch(): number {
  return mediaCacheEpoch;
}

/** 仅清理统计缓存（如短链变更），不影响媒体列表缓存 */
export function invalidateStatsCache(): void {
  statsEpoch++;
  statsCache.clear();
}

/** 清理统计缓存并使媒体列表缓存失效（对象增删改、协作者清文件、策略变更） */
export function invalidateMediaCache(): void {
  mediaCacheEpoch++;
  statsEpoch++;
  statsCache.clear();
}

export async function fetchCloudflareR2Analytics(
  accountId: string,
  apiToken: string,
  bucketName: string,
): Promise<CloudflareAnalyticsSummary | undefined> {
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthStartIso = monthStart.toISOString();
  const nowIso = now.toISOString();

  const query = `
    query R2MonthlyUsage($accountTag: String!, $bucketName: String!, $since: Time!, $until: Time!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          r2OperationsAdaptiveGroups(
            limit: 100
            filter: { bucketName: $bucketName, datetime_geq: $since, datetime_leq: $until }
          ) {
            sum { requests }
            dimensions { actionType }
          }
          r2StorageAdaptiveGroups(
            limit: 1
            orderBy: [datetime_DESC]
            filter: { bucketName: $bucketName, datetime_geq: $since, datetime_leq: $until }
          ) {
            max { payloadSize metadataSize objectCount }
          }
        }
      }
    }
  `;

  try {
    const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query,
        variables: {
          accountTag: accountId,
          bucketName,
          since: monthStartIso,
          until: nowIso,
        },
      }),
      redirect: 'manual',
    });
    if (!res.ok) return undefined;
    const json = (await res.json()) as {
      data?: {
        viewer?: {
          accounts?: Array<{
            r2OperationsAdaptiveGroups?: Array<{
              sum?: { requests?: number };
              dimensions?: { actionType?: string };
            }>;
            r2StorageAdaptiveGroups?: Array<{
              max?: { payloadSize?: number; metadataSize?: number; objectCount?: number };
            }>;
          }>;
        };
      };
    };

    const account = json.data?.viewer?.accounts?.[0];
    if (!account) return undefined;

    const classAActions = new Set([
      'ListBuckets',
      'PutBucket',
      'ListObjects',
      'PutObject',
      'CopyObject',
      'CompleteMultipartUpload',
      'CreateMultipartUpload',
      'LifecycleStorageTierTransition',
      'ListMultipartUploads',
      'UploadPart',
      'UploadPartCopy',
      'ListParts',
      'PutBucketEncryption',
      'PutBucketCors',
      'PutBucketLifecycleConfiguration',
    ]);
    const classBActions = new Set([
      'HeadBucket',
      'HeadObject',
      'GetObject',
      'UsageSummary',
      'GetBucketEncryption',
      'GetBucketLocation',
      'GetBucketCors',
      'GetBucketLifecycleConfiguration',
      'ReportUsageSummary',
    ]);

    let classAOps = 0;
    let classBOps = 0;
    for (const row of account.r2OperationsAdaptiveGroups ?? []) {
      const reqs = Number(row.sum?.requests ?? 0);
      const action = row.dimensions?.actionType ?? '';
      if (classAActions.has(action)) classAOps += reqs;
      else if (classBActions.has(action)) classBOps += reqs;
    }

    const storageRow = account.r2StorageAdaptiveGroups?.[0]?.max;
    const storageBytes = Number(storageRow?.payloadSize ?? 0) + Number(storageRow?.metadataSize ?? 0);
    const objectCount = Number(storageRow?.objectCount ?? 0);

    return {
      monthStart: monthStartIso,
      classAOps,
      classBOps,
      storageBytes,
      objectCount,
      classAPercent: Number(((classAOps / R2_FREE_TIER.classAOps) * 100).toFixed(2)),
      classBPercent: Number(((classBOps / R2_FREE_TIER.classBOps) * 100).toFixed(2)),
      storagePercent: Number(((storageBytes / R2_FREE_TIER.storageBytes) * 100).toFixed(2)),
    };
  } catch {
    return undefined;
  }
}

export async function computeBucketStats(
  env: WorkerEnv,
  policy: PolicyConfig,
  actor?: AuthActor,
  force = false,
): Promise<BucketStats> {
  const isMember = Boolean(actor && actor.role === 'member');
  const prefixFilter = isMember && actor?.allowedPrefix ? actor.allowedPrefix : '';
  const memberQuotaMb = isMember ? (actor?.quotaMb ?? policy.memberQuotaMb) : 0;
  const cacheKey = `${env.R2_BUCKET_NAME || 'bucket'}:${prefixFilter}:${memberQuotaMb}`;
  const now = Date.now();
  const cached = statsCache.get(cacheKey);
  if (!force && cached && cached.bucket === env.BUCKET && cached.expiresAt > now) {
    return cached.stats;
  }

  // 记录扫描起点代数，防止扫描期间发生写操作失效缓存后，旧扫描结果并发回填污染 statsCache
  const startEpoch = statsEpoch;

  let totalObjects = 0;
  let totalBytes = 0;
  let totalLinks = 0;
  let truncated = false;

  const groupMap = new Map<string, GroupSummary>();
  const extMap = new Map<string, { ext: string; count: number; bytes: number }>();

  let cursor: string | undefined;
  const maxPages = 50; // 最多扫 50,000 个对象，避免单次请求超时
  for (let page = 0; page < maxPages; page++) {
    const listed = await env.BUCKET.list({
      prefix: prefixFilter || undefined,
      limit: 1000,
      cursor,
    });

    for (const obj of listed.objects) {
      if (obj.key.startsWith(INTERNAL_PREFIX)) {
        if (obj.key.startsWith(LINKS_PREFIX) && obj.key.endsWith('.json')) {
          totalLinks++;
        }
        continue;
      }

      totalObjects++;
      totalBytes += obj.size;

      const groupName = extractGroupFromKey(obj.key);
      const groupPrefix = groupName === 'default' ? '' : `${groupName}/`;
      let grp = groupMap.get(groupName);
      if (!grp) {
        grp = {
          name: groupName,
          prefix: groupPrefix,
          count: 0,
          bytes: 0,
          isPrivate: groupPrefix ? isKeyInPrivatePrefix(groupPrefix, policy.privatePrefixes) : false,
        };
        groupMap.set(groupName, grp);
      }
      grp.count++;
      grp.bytes += obj.size;

      const ext = extractExtension(obj.key);
      let extItem = extMap.get(ext);
      if (!extItem) {
        extItem = { ext, count: 0, bytes: 0 };
        extMap.set(ext, extItem);
      }
      extItem.count++;
      extItem.bytes += obj.size;
    }

    if (!listed.truncated) break;
    cursor = listed.cursor;
    if (page === maxPages - 1) {
      truncated = true;
    }
  }

  // 协作者精确统计自己名下的短链条数（通过 R2 list metadata 避免 N+1 读取）
  if (isMember && actor) {
    const maxLinks = actor.maxLinks ?? policy.memberMaxLinks;
    totalLinks = maxLinks === 0 ? 0 : await countLinksByActor(env.BUCKET, actor);
  }

  const groups = [...groupMap.values()].sort((a, b) => {
    if (a.name === 'default') return 1;
    if (b.name === 'default') return -1;
    return b.count - a.count || a.name.localeCompare(b.name);
  });

  const byExtension = [...extMap.values()].sort((a, b) => b.bytes - a.bytes || b.count - a.count);

  const memberQuotaBytes = isMember && memberQuotaMb > 0 ? memberQuotaMb * 1024 * 1024 : 0;
  const quotaBytes = memberQuotaBytes > 0 ? memberQuotaBytes : R2_FREE_TIER.storageBytes;
  const usedPercent = Number(((totalBytes / quotaBytes) * 100).toFixed(2));
  const usedGb = Number((totalBytes / 1_000_000_000).toFixed(3));
  const quotaGb = Number((quotaBytes / 1_000_000_000).toFixed(1));

  let analytics: CloudflareAnalyticsSummary | undefined;
  if (
    (!actor || actor.role === 'admin') &&
    env.CF_ACCOUNT_ID &&
    env.CF_API_TOKEN &&
    env.R2_BUCKET_NAME
  ) {
    analytics = await fetchCloudflareR2Analytics(
      env.CF_ACCOUNT_ID,
      env.CF_API_TOKEN,
      env.R2_BUCKET_NAME,
    );
  }

  const stats: BucketStats = {
    totalObjects,
    totalBytes,
    totalLinks,
    quotaBytes,
    usedPercent,
    usedGb,
    quotaGb,
    ...(isMember ? { memberQuotaBytes } : {}),
    groups,
    byExtension,
    truncated,
    generatedAt: new Date().toISOString(),
    ...(analytics ? { analytics } : {}),
  };

  if (statsEpoch === startEpoch) {
    const writeNow = Date.now();
    for (const [k, entry] of statsCache) {
      if (entry.expiresAt <= writeNow) statsCache.delete(k);
    }
    if (statsCache.has(cacheKey)) {
      statsCache.delete(cacheKey);
    } else if (statsCache.size >= MAX_STATS_CACHE_ENTRIES) {
      const oldestKey = statsCache.keys().next().value;
      if (oldestKey !== undefined) statsCache.delete(oldestKey);
    }

    statsCache.set(cacheKey, {
      bucket: env.BUCKET,
      scopeKey: cacheKey,
      stats,
      expiresAt: writeNow + STATS_CACHE_TTL_MS,
    });
  }

  return stats;
}
