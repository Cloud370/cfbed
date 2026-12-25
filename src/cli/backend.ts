import {
  INTERNAL_PREFIX,
  LINKS_PREFIX,
  POLICY_KEY,
  R2_FREE_TIER,
} from '../shared/constants.js';
import {
  parseDurationSeconds,
  signObjectPath,
} from '../shared/signing.js';
import {
  createDefaultPolicy,
  type BucketStats,
  type GroupSummary,
  type ObjectItem,
  type ObjectVisibility,
  type PolicyConfig,
  type ShortLinkMode,
  type ShortLinkRecord,
} from '../shared/types.js';
import {
  buildPublicUrl,
  buildShortUrl,
  computeMovedKeyForGroup,
  detectMimeType,
  extractExtension,
  extractGroupFromKey,
  generateObjectKey,
  generateShortSlug,
  isKeyInPrivatePrefix,
  normalizeObjectKey,
  normalizePrefix,
  normalizeSlug,
  sanitizePolicyPatch,
  validateShortLinkTarget,
} from '../shared/validation.js';
import { fetchCloudflareR2Analytics } from '../worker/stats.js';
import { CliError, type CliProfile } from './config.js';
import { R2S3Client } from './r2-s3.js';
import { type DecoratedLink, WorkerApiClient } from './worker-client.js';

export type TransportMode = 'worker' | 'r2';

export function resolveTransport(profile: CliProfile, via?: string): TransportMode {
  if (via === 'r2') {
    if (!profile.r2) {
      throw new CliError(
        `Profile "${profile.name}" does not have R2 S3 credentials configured. Add them with \`cfbed profile add ${profile.name} --mode r2 ...\` or omit --via r2.`,
        2,
      );
    }
    return 'r2';
  }
  if (via === 'worker') {
    if (!profile.endpoint || !profile.token) {
      throw new CliError(
        `Profile "${profile.name}" is missing worker endpoint or token.`,
        2,
      );
    }
    return 'worker';
  }
  return profile.mode;
}

function getWorkerClient(profile: CliProfile): WorkerApiClient {
  if (!profile.endpoint || !profile.token) {
    throw new CliError(
      `Profile "${profile.name}" requires endpoint and token for worker mode.`,
      2,
    );
  }
  return new WorkerApiClient(profile.endpoint, profile.token);
}

function getR2Client(profile: CliProfile): R2S3Client {
  if (!profile.r2) {
    throw new CliError(
      `Profile "${profile.name}" requires R2 S3 credentials for direct R2 mode.`,
      2,
    );
  }
  return new R2S3Client(profile.r2);
}

function resolveBaseUrlForR2(profile: CliProfile, policy?: PolicyConfig): string {
  const base = policy?.publicBaseUrl || profile.publicBaseUrl || profile.endpoint;
  if (!base) {
    throw new CliError(
      `Profile "${profile.name}" needs --public-url or --url to construct public links.`,
      2,
    );
  }
  return base.replace(/\/+$/, '');
}

async function loadR2Policy(r2: R2S3Client): Promise<PolicyConfig> {
  const text = await r2.getObjectText(POLICY_KEY);
  if (!text) return createDefaultPolicy();
  try {
    return { ...createDefaultPolicy(), ...(JSON.parse(text) as Partial<PolicyConfig>) };
  } catch {
    return createDefaultPolicy();
  }
}

async function saveR2Policy(r2: R2S3Client, policy: PolicyConfig): Promise<PolicyConfig> {
  const normalized: PolicyConfig = {
    ...policy,
    version: 2,
    updatedAt: new Date().toISOString(),
  };
  await r2.putObject(
    POLICY_KEY,
    JSON.stringify(normalized, null, 2),
    'application/json; charset=utf-8',
  );
  return normalized;
}

export class CfbedBackend {
  public readonly transport: TransportMode;

  constructor(
    public readonly profile: CliProfile,
    via?: string,
  ) {
    this.transport = resolveTransport(profile, via);
  }

  async testConnection(): Promise<Record<string, unknown>> {
    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      const info = await api.whoami();
      return {
        transport: 'worker',
        endpoint: this.profile.endpoint,
        account: info.account,
        bucket: info.bucket,
        role: info.actor.role,
        actorName: info.actor.name,
        displayName: info.actor.displayName || info.actor.name,
        source: info.actor.source || (info.actor.role === 'admin' ? 'admin' : 'token'),
        allowedPrefix: info.actor.allowedPrefix || null,
        quotaMb: info.actor.quotaMb ?? null,
        maxLinks: info.actor.maxLinks ?? null,
        publicBaseUrl: info.publicBaseUrl,
      };
    }

    const r2 = getR2Client(this.profile);
    const listed = await r2.listObjectsV2({ limit: 1 });
    return {
      transport: 'r2',
      accountId: this.profile.r2!.accountId,
      bucket: this.profile.r2!.bucket,
      reachable: true,
      sampleCount: listed.objects.length,
      publicBaseUrl: this.profile.publicBaseUrl || this.profile.endpoint || null,
    };
  }

  async upload(params: {
    data: Uint8Array;
    filename: string;
    contentType: string;
    key?: string;
    group?: string;
    prefix?: string;
    flat?: boolean;
    visibility?: ObjectVisibility;
    shorten?: boolean;
    slug?: string;
  }): Promise<{ object: ObjectItem; shortUrl?: string; slug?: string }> {
    const group = params.group ?? this.profile.defaultGroup;

    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      const res = await api.upload({ ...params, group });
      return {
        object: res.object,
        shortUrl: res.shortUrl,
        slug: res.slug,
      };
    }

    const r2 = getR2Client(this.profile);
    const policy = await loadR2Policy(r2);
    const baseUrl = resolveBaseUrlForR2(this.profile, policy);
    const key = params.key
      ? normalizeObjectKey(params.key)
      : generateObjectKey({
          filename: params.filename,
          contentType: params.contentType,
          group: group || policy.defaultGroup,
          prefix: params.prefix,
          flat: params.flat,
        });

    const visibility: ObjectVisibility = params.visibility === 'private' ? 'private' : 'public';
    const uploadedAt = new Date().toISOString();
    const put = await r2.putObject(key, params.data, params.contentType, {
      visibility,
      disabled: '0',
      owner: this.profile.name,
      uploaded_at: uploadedAt,
      original_name: params.filename.slice(0, 180),
    });

    const url = buildPublicUrl(baseUrl, key);
    const effectiveVisibility: ObjectVisibility =
      visibility === 'private' || isKeyInPrivatePrefix(key, policy.privatePrefixes)
        ? 'private'
        : 'public';

    const object: ObjectItem = {
      key,
      group: extractGroupFromKey(key),
      size: put.size,
      etag: put.etag,
      contentType: params.contentType,
      uploaded: uploadedAt,
      visibility,
      effectiveVisibility,
      disabled: false,
      owner: this.profile.name,
      originalName: params.filename,
      url,
      markdown: `![${params.filename.replace(/[\[\]\r\n]/g, '')}](${url})`,
    };

    let shortUrl: string | undefined;
    let slug: string | undefined;
    if (params.shorten) {
      const link = await this.createLink({
        target: key,
        slug: params.slug,
        mode: 'proxy',
        note: params.filename,
      });
      shortUrl = link.shortUrl;
      slug = link.slug;
    }

    return { object, shortUrl, slug };
  }

  async list(opts: {
    group?: string;
    prefix?: string;
    q?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: ObjectItem[]; nextCursor: string | null }> {
    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      const res = await api.listObjects(opts);
      return { items: res.items, nextCursor: res.nextCursor };
    }

    const r2 = getR2Client(this.profile);
    const policy = await loadR2Policy(r2);
    const baseUrl = resolveBaseUrlForR2(this.profile, policy);
    const limit = Math.max(1, Math.min(200, opts.limit ?? 60));

    let prefix = '';
    if (opts.prefix) prefix = normalizePrefix(opts.prefix);
    else if (opts.group && opts.group !== 'all' && opts.group !== 'default') {
      prefix = normalizePrefix(opts.group);
    }

    const query = (opts.q || '').trim().toLowerCase();
    const collected = [];
    let cursor = opts.cursor;
    let nextCursor: string | null = null;

    for (let safety = 0; safety < 20 && collected.length < limit; safety++) {
      const remaining = limit - collected.length;
      const listed = await r2.listObjectsV2({
        prefix: prefix || undefined,
        cursor,
        limit: remaining,
      });

      for (const o of listed.objects) {
        if (o.key.startsWith(INTERNAL_PREFIX)) continue;
        if (opts.group === 'default' && o.key.includes('/')) continue;
        if (query && !o.key.toLowerCase().includes(query)) continue;
        collected.push(o);
      }

      if (!listed.truncated) {
        nextCursor = null;
        break;
      }
      cursor = listed.nextContinuationToken;
      nextCursor = listed.nextContinuationToken || null;
      if (collected.length >= limit) break;
    }

    collected.sort((a, b) => Date.parse(b.lastModified) - Date.parse(a.lastModified));

    const items: ObjectItem[] = collected.map((o) => {
      const url = buildPublicUrl(baseUrl, o.key);
      const isPriv = isKeyInPrivatePrefix(o.key, policy.privatePrefixes);
      const label = o.key.split('/').pop() || o.key;
      return {
        key: o.key,
        group: extractGroupFromKey(o.key),
        size: o.size,
        etag: o.etag,
        contentType: detectMimeType(o.key),
        uploaded: o.lastModified,
        visibility: isPriv ? 'private' : 'public',
        effectiveVisibility: isPriv ? 'private' : 'public',
        disabled: false,
        owner: this.profile.name,
        url,
        markdown: `![${label}](${url})`,
      };
    });

    return { items, nextCursor };
  }

  async patchObject(
    rawKey: string,
    patch: {
      visibility?: ObjectVisibility;
      disabled?: boolean;
      moveToKey?: string;
      moveToGroup?: string;
    },
  ): Promise<{ object: ObjectItem; movedFrom?: string }> {
    const key = normalizeObjectKey(rawKey);
    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      const res = await api.patchObject(key, patch);
      return { object: res.object, movedFrom: res.movedFrom };
    }

    const r2 = getR2Client(this.profile);
    const policy = await loadR2Policy(r2);
    const baseUrl = resolveBaseUrlForR2(this.profile, policy);
    const head = await r2.headObject(key);
    if (!head) throw new CliError(`Object not found: ${key}`, 3);

    const nextMeta: Record<string, string> = { ...head.customMetadata };
    if (patch.visibility) nextMeta.visibility = patch.visibility;
    if (typeof patch.disabled === 'boolean') nextMeta.disabled = patch.disabled ? '1' : '0';

    let targetKey = key;
    if (patch.moveToKey) {
      targetKey = normalizeObjectKey(patch.moveToKey);
    } else if (typeof patch.moveToGroup === 'string') {
      targetKey = computeMovedKeyForGroup(key, patch.moveToGroup);
    }

    await r2.copyObject(key, targetKey, head.contentType, nextMeta);
    if (targetKey !== key) {
      await r2.deleteObject(key);
    }

    const url = buildPublicUrl(baseUrl, targetKey);
    const visibility: ObjectVisibility = nextMeta.visibility === 'private' ? 'private' : 'public';
    const effectiveVisibility: ObjectVisibility =
      visibility === 'private' || isKeyInPrivatePrefix(targetKey, policy.privatePrefixes)
        ? 'private'
        : 'public';

    return {
      movedFrom: targetKey !== key ? key : undefined,
      object: {
        key: targetKey,
        group: extractGroupFromKey(targetKey),
        size: head.size,
        etag: head.etag,
        contentType: head.contentType,
        uploaded: head.lastModified,
        visibility,
        effectiveVisibility,
        disabled: nextMeta.disabled === '1',
        owner: nextMeta.owner || this.profile.name,
        originalName: nextMeta.original_name,
        url,
        markdown: `![${targetKey.split('/').pop() || targetKey}](${url})`,
      },
    };
  }

  async deleteObjects(rawKeys: string[]): Promise<{ deleted: string[]; count: number }> {
    const keys = rawKeys.map((k) => normalizeObjectKey(k));
    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      if (keys.length === 1) {
        await api.deleteObject(keys[0]!);
        return { deleted: keys, count: 1 };
      }
      const res = await api.batchDelete(keys);
      return { deleted: res.deleted, count: res.count };
    }

    const r2 = getR2Client(this.profile);
    for (const k of keys) {
      await r2.deleteObject(k);
    }
    return { deleted: keys, count: keys.length };
  }

  /**
   * 生成临时签名外链：
   * - 若本地显式存有 `signingSecret`（或处于 R2 直连模式），纯离线 0 请求签发；
   * - 否则走 Worker `/api/sign`，保证与服务端独立 VAULT_KEY 100% 一致。
   */
  async sign(
    rawKey: string,
    ttl = '1h',
    forceRemote = false,
  ): Promise<{ key: string; url: string; expiresAt: string; ttlSeconds: number; offline: boolean }> {
    const key = normalizeObjectKey(rawKey);
    const ttlSec = parseDurationSeconds(ttl);
    const isMemberToken = Boolean(
      this.profile.token?.startsWith('cfbu_') || this.profile.token?.startsWith('cfbs_'),
    );

    const localSecret = this.profile.signingSecret?.trim();

    const localBaseUrl = (this.profile.publicBaseUrl || this.profile.endpoint || '').replace(
      /\/+$/,
      '',
    );

    if (!forceRemote && localSecret && localBaseUrl && !isMemberToken) {
      const exp = Math.floor(Date.now() / 1000) + ttlSec;
      const sig = await signObjectPath(key, exp, localSecret);
      const signedUrl = `${buildPublicUrl(localBaseUrl, key)}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
      return {
        key,
        url: signedUrl,
        expiresAt: new Date(exp * 1000).toISOString(),
        ttlSeconds: ttlSec,
        offline: true,
      };
    }

    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      const res = await api.signObject(key, ttl);
      return {
        key: res.key,
        url: res.url,
        expiresAt: res.expiresAt,
        ttlSeconds: res.ttlSeconds,
        offline: false,
      };
    }

    throw new CliError(
      'Cannot sign URL offline: configure --signing-secret and --public-url on this profile (or use --via worker).',
      2,
    );
  }

  async getStats(fresh = false): Promise<BucketStats> {
    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      const res = await api.getStats(fresh);
      return res.stats;
    }

    const r2 = getR2Client(this.profile);
    const policy = await loadR2Policy(r2);
    let totalObjects = 0;
    let totalBytes = 0;
    let totalLinks = 0;
    let truncated = false;
    const groupMap = new Map<string, GroupSummary>();
    const extMap = new Map<string, { ext: string; count: number; bytes: number }>();

    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const listed = await r2.listObjectsV2({ limit: 1000, cursor });
      for (const obj of listed.objects) {
        if (obj.key.startsWith(INTERNAL_PREFIX)) {
          if (obj.key.startsWith(LINKS_PREFIX) && obj.key.endsWith('.json')) {
            totalLinks++;
          }
          continue;
        }
        totalObjects++;
        totalBytes += obj.size;
        const gName = extractGroupFromKey(obj.key);
        const gPrefix = gName === 'default' ? '' : `${gName}/`;
        let g = groupMap.get(gName);
        if (!g) {
          g = {
            name: gName,
            prefix: gPrefix,
            count: 0,
            bytes: 0,
            isPrivate: gPrefix ? isKeyInPrivatePrefix(gPrefix, policy.privatePrefixes) : false,
          };
          groupMap.set(gName, g);
        }
        g.count++;
        g.bytes += obj.size;

        const ext = extractExtension(obj.key);
        let e = extMap.get(ext);
        if (!e) {
          e = { ext, count: 0, bytes: 0 };
          extMap.set(ext, e);
        }
        e.count++;
        e.bytes += obj.size;
      }

      if (!listed.truncated) break;
      cursor = listed.nextContinuationToken;
      if (page === 49) truncated = true;
    }

    const quotaBytes = R2_FREE_TIER.storageBytes;
    const analytics =
      this.profile.cfApiToken && this.profile.r2
        ? await fetchCloudflareR2Analytics(
            this.profile.r2.accountId,
            this.profile.cfApiToken,
            this.profile.r2.bucket,
          )
        : undefined;

    return {
      totalObjects,
      totalBytes,
      totalLinks,
      quotaBytes,
      usedPercent: Number(((totalBytes / quotaBytes) * 100).toFixed(2)),
      usedGb: Number((totalBytes / 1_000_000_000).toFixed(3)),
      quotaGb: Number((quotaBytes / 1_000_000_000).toFixed(1)),
      groups: [...groupMap.values()].sort((a, b) =>
        a.name === 'default' ? 1 : b.name === 'default' ? -1 : b.count - a.count,
      ),
      byExtension: [...extMap.values()].sort((a, b) => b.bytes - a.bytes),
      truncated,
      generatedAt: new Date().toISOString(),
      ...(analytics ? { analytics } : {}),
    };
  }

  async getPolicy(): Promise<PolicyConfig> {
    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      return (await api.getPolicy()).policy;
    }
    const r2 = getR2Client(this.profile);
    return loadR2Policy(r2);
  }

  async updatePolicy(patch: Partial<PolicyConfig>): Promise<PolicyConfig> {
    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      return (await api.updatePolicy(patch)).policy;
    }
    const r2 = getR2Client(this.profile);
    const current = await loadR2Policy(r2);
    const updated = sanitizePolicyPatch(current, patch);
    await saveR2Policy(r2, updated);
    return updated;
  }

  async listLinks(q?: string): Promise<DecoratedLink[]> {
    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      return (await api.listLinks(q)).items;
    }
    const r2 = getR2Client(this.profile);
    const policy = await loadR2Policy(r2);
    const baseUrl = resolveBaseUrlForR2(this.profile, policy);
    const listed = await r2.listObjectsV2({ prefix: LINKS_PREFIX, limit: 500 });
    const items: DecoratedLink[] = [];
    for (const obj of listed.objects) {
      if (!obj.key.endsWith('.json')) continue;
      const text = await r2.getObjectText(obj.key);
      if (!text) continue;
      try {
        const rec = JSON.parse(text) as ShortLinkRecord;
        if (q) {
          const hay = `${rec.slug} ${rec.target} ${rec.note || ''} ${rec.owner}`.toLowerCase();
          if (!hay.includes(q.toLowerCase())) continue;
        }
        items.push({
          ...rec,
          shortUrl: buildShortUrl(baseUrl, rec.slug, policy.shortLinkPrefix),
          targetUrl:
            rec.targetType === 'image' ? buildPublicUrl(baseUrl, rec.target) : rec.target,
        });
      } catch {}
    }
    items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return items;
  }

  async createLink(input: {
    target: string;
    slug?: string;
    mode?: ShortLinkMode;
    statusCode?: 301 | 302 | 307 | 308;
    ttl?: string;
    note?: string;
  }): Promise<DecoratedLink> {
    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      return (await api.createLink(input)).link;
    }
    const r2 = getR2Client(this.profile);
    const policy = await loadR2Policy(r2);
    const baseUrl = resolveBaseUrlForR2(this.profile, policy);
    const { target, targetType } = validateShortLinkTarget(input.target);
    const slug = input.slug ? normalizeSlug(input.slug) : generateShortSlug(6);
    const key = `${LINKS_PREFIX}${slug}.json`;
    if (await r2.headObject(key)) {
      throw new CliError(`Short link slug "${slug}" already exists`, 3);
    }
    const expiresAt = input.ttl
      ? new Date(Date.now() + parseDurationSeconds(input.ttl) * 1000).toISOString()
      : undefined;
    const nowIso = new Date().toISOString();
    const record: ShortLinkRecord = {
      slug,
      target,
      targetType,
      mode: targetType === 'image' ? (input.mode === 'redirect' ? 'redirect' : 'proxy') : 'redirect',
      statusCode: input.statusCode ?? 302,
      ...(expiresAt ? { expiresAt } : {}),
      disabled: false,
      ...(input.note ? { note: input.note.trim().slice(0, 240) } : {}),
      owner: this.profile.name,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await r2.putObject(key, JSON.stringify(record, null, 2), 'application/json; charset=utf-8');
    return {
      ...record,
      shortUrl: buildShortUrl(baseUrl, slug, policy.shortLinkPrefix),
      targetUrl: targetType === 'image' ? buildPublicUrl(baseUrl, target) : target,
    };
  }

  async updateLink(
    rawSlug: string,
    patch: {
      target?: string;
      mode?: ShortLinkMode;
      ttl?: string | null;
      disabled?: boolean;
      note?: string;
    },
  ): Promise<DecoratedLink> {
    const slug = normalizeSlug(rawSlug);
    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      return (await api.updateLink(slug, patch)).link;
    }
    const r2 = getR2Client(this.profile);
    const policy = await loadR2Policy(r2);
    const baseUrl = resolveBaseUrlForR2(this.profile, policy);
    const key = `${LINKS_PREFIX}${slug}.json`;
    const raw = await r2.getObjectText(key);
    if (!raw) throw new CliError(`Short link "${slug}" not found`, 3);
    const rec = JSON.parse(raw) as ShortLinkRecord;
    const next: ShortLinkRecord = { ...rec, updatedAt: new Date().toISOString() };
    if (patch.target) {
      const v = validateShortLinkTarget(patch.target);
      next.target = v.target;
      next.targetType = v.targetType;
      if (v.targetType === 'url') next.mode = 'redirect';
    }
    if (patch.mode) next.mode = next.targetType === 'image' ? patch.mode : 'redirect';
    if (patch.ttl === null) delete next.expiresAt;
    else if (patch.ttl) {
      next.expiresAt = new Date(Date.now() + parseDurationSeconds(patch.ttl) * 1000).toISOString();
    }
    if (typeof patch.disabled === 'boolean') next.disabled = patch.disabled;
    if (typeof patch.note === 'string') next.note = patch.note.trim().slice(0, 240);
    await r2.putObject(key, JSON.stringify(next, null, 2), 'application/json; charset=utf-8');
    return {
      ...next,
      shortUrl: buildShortUrl(baseUrl, slug, policy.shortLinkPrefix),
      targetUrl: next.targetType === 'image' ? buildPublicUrl(baseUrl, next.target) : next.target,
    };
  }

  async deleteLink(rawSlug: string): Promise<{ deleted: string }> {
    const slug = normalizeSlug(rawSlug);
    if (this.transport === 'worker') {
      const api = getWorkerClient(this.profile);
      await api.deleteLink(slug);
      return { deleted: slug };
    }
    const r2 = getR2Client(this.profile);
    await r2.deleteObject(`${LINKS_PREFIX}${slug}.json`);
    return { deleted: slug };
  }

  private requireWorkerForUsers(): WorkerApiClient {
    if (this.transport !== 'worker') {
      throw new CliError('Collaborator management requires worker mode (pass --via worker or use a worker profile).', 2);
    }
    return getWorkerClient(this.profile);
  }

  async listUsers() {
    return this.requireWorkerForUsers().listUsers();
  }

  async createUser(input: { displayName: string; username?: string; quotaMb?: number }) {
    return this.requireWorkerForUsers().createUser(input);
  }

  async getUserSecret(id: string) {
    return this.requireWorkerForUsers().getUserSecret(id);
  }

  async rotateUserSecret(id: string) {
    return this.requireWorkerForUsers().rotateUserSecret(id);
  }

  async updateUser(id: string, patch: { disabled?: boolean; displayName?: string; quotaMb?: number | null }) {
    return this.requireWorkerForUsers().updateUser(id, patch);
  }

  async deleteUser(id: string, purgeFiles = false) {
    return this.requireWorkerForUsers().deleteUser(id, purgeFiles);
  }
}
