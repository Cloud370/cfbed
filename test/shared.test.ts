import { describe, expect, it } from 'vitest';
import {
  decryptVaultSecret,
  deriveSigningSecret,
  encryptVaultSecret,
  parseDurationSeconds,
  signObjectPath,
  timingSafeEqualStr,
  verifyObjectSignature,
} from '../src/shared/signing.js';
import {
  computeMovedKeyForGroup,
  decodeMetadataValue,
  encodeMetadataValue,
  extractGroupFromKey,
  isSafeInlineMime,
  matchesReferer,
  normalizeMemberUsername,
  normalizeObjectKey,
  normalizePrefix,
  normalizeRefererRule,
  normalizeSlug,
  validateShortLinkTarget,
} from '../src/shared/validation.js';

describe('shared/validation', () => {
  it('normalizes valid keys and rejects traversal or reserved paths', () => {
    expect(normalizeObjectKey('/blog/2026-12/a.webp')).toBe('blog/2026-12/a.webp');
    expect(() => normalizeObjectKey('')).toThrow();
    expect(() => normalizeObjectKey('../secret.png')).toThrow();
    expect(() => normalizeObjectKey('blog/../secret.png')).toThrow();
    expect(() => normalizeObjectKey('_cfbed/policy.json')).toThrow();
    expect(() => normalizeObjectKey('api/upload')).toThrow();
    expect(() => normalizeObjectKey('s/abc')).toThrow();
    expect(() => normalizeObjectKey('_ui/app.js')).toThrow();
    expect(() => normalizeObjectKey('blog/a?x=1')).toThrow();
  });

  it('extracts path-based groups cleanly without a database', () => {
    expect(extractGroupFromKey('hero.png')).toBe('default');
    expect(extractGroupFromKey('blog/2026-12/cover.webp')).toBe('blog');
    expect(extractGroupFromKey('private/doc.png')).toBe('private');
    expect(extractGroupFromKey('u/alice/2026-12/shot.mp4')).toBe('u/alice');
    expect(extractGroupFromKey('friends/alice/2026-12/shot.mp4')).toBe('friends/alice');
    expect(normalizeMemberUsername('  Alice_Dev!  ')).toBe('alice_dev');
    expect(normalizeMemberUsername('小红', 'u-1234')).toBe('u-1234');
    expect(normalizePrefix('/blog/sub/')).toBe('blog/sub/');
    expect(computeMovedKeyForGroup('blog/2026-12/a.png', 'default')).toBe('a.png');
    expect(extractGroupFromKey(computeMovedKeyForGroup('blog/2026-12/a.png', 'default'))).toBe('default');
    expect(computeMovedKeyForGroup('blog/2026-12/a.png', 'archive')).toBe('archive/2026-12/a.png');
    const encoded = encodeMetadataValue('截图 2026.png');
    expect(/^[\x20-\x7e]*$/.test(encoded)).toBe(true);
    expect(decodeMetadataValue(encoded)).toBe('截图 2026.png');
  });

  it('validates short link slugs and blocks dangerous redirect schemes', () => {
    expect(normalizeSlug('pr-demo_01')).toBe('pr-demo_01');
    expect(() => normalizeSlug('api')).toThrow();
    expect(() => normalizeSlug('../evil')).toThrow();
    expect(() => normalizeSlug('')).toThrow();

    expect(validateShortLinkTarget('https://github.com/org/repo')).toEqual({
      target: 'https://github.com/org/repo',
      targetType: 'url',
    });
    expect(validateShortLinkTarget('pr/2026-12/demo.mp4')).toEqual({
      target: 'pr/2026-12/demo.mp4',
      targetType: 'image',
    });
    expect(() => validateShortLinkTarget('javascript:alert(1)', 'url')).toThrow();
    expect(() => validateShortLinkTarget('data:text/html,<script>alert(1)</script>', 'url')).toThrow();
  });

  it('matches referer rules accurately without suffix spoofing', () => {
    expect(normalizeRefererRule('https://Blog.Example.com/post')).toBe('blog.example.com');
    expect(normalizeRefererRule('*.Example.com')).toBe('*.example.com');

    const rules = ['example.com', '*.docs.example.net'];
    expect(matchesReferer('https://example.com/a', rules, false)).toBe(true);
    expect(matchesReferer('https://blog.docs.example.net/post', rules, false)).toBe(true);
    expect(matchesReferer('https://evil-example.com/', rules, false)).toBe(false);
    expect(matchesReferer('https://docs.example.net/', rules, false)).toBe(false);
    expect(matchesReferer(null, rules, false)).toBe(false);
    expect(matchesReferer(null, rules, true)).toBe(true);
    expect(matchesReferer('https://img.self.example/', rules, false, 'img.self.example')).toBe(true);
  });

  it('classifies safe inline media vs script-capable formats', () => {
    expect(isSafeInlineMime('image/webp')).toBe(true);
    expect(isSafeInlineMime('image/gif')).toBe(true);
    expect(isSafeInlineMime('video/mp4')).toBe(true);
    expect(isSafeInlineMime('video/webm')).toBe(true);
    expect(isSafeInlineMime('image/svg+xml')).toBe(false);
    expect(isSafeInlineMime('text/html')).toBe(false);
  });
});

describe('shared/signing & vault encryption', () => {
  it('derives deterministic signing secret and verifies HMAC signatures', async () => {
    const secretA = await deriveSigningSecret('vault-master-secret');
    const secretB = await deriveSigningSecret('vault-master-secret');
    const secretOther = await deriveSigningSecret('other-secret');
    expect(secretA).toBe(secretB);
    expect(secretA).not.toBe(secretOther);

    const now = 1_800_000_000;
    const exp = now + 3600;
    const sig = await signObjectPath('private/demo.mp4', exp, secretA);

    expect(await verifyObjectSignature('private/demo.mp4', String(exp), sig, secretA, now)).toBe(true);
    expect(await verifyObjectSignature('private/demo.mp4', String(exp), sig, secretA, exp + 1)).toBe(false);
    expect(await verifyObjectSignature('private/other.mp4', String(exp), sig, secretA, now)).toBe(false);
    expect(await verifyObjectSignature('private/demo.mp4', String(exp), sig, secretOther, now)).toBe(false);
  });

  it('encrypts and decrypts collaborator secrets with AES-256-GCM and rejects wrong keys or tampered ciphertexts', async () => {
    const vaultKey = 'cfbv_independent_vault_key_123456';
    const rawToken = 'cfbu_m_abc1234567.secretpayloadxyz9876543210';
    const ct1 = await encryptVaultSecret(rawToken, vaultKey);
    const ct2 = await encryptVaultSecret(rawToken, vaultKey);

    expect(ct1).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(ct1).not.toBe(ct2); // random 12-byte IV each time
    expect(await decryptVaultSecret(ct1, vaultKey)).toBe(rawToken);
    expect(await decryptVaultSecret(ct2, vaultKey)).toBe(rawToken);
    expect(await decryptVaultSecret(ct1, 'wrong-vault-key')).toBeNull();
    expect(await decryptVaultSecret(ct1.slice(0, -2) + 'AA', vaultKey)).toBeNull();
  });

  it('parses human durations and compares strings safely', async () => {
    expect(parseDurationSeconds('30m')).toBe(1800);
    expect(parseDurationSeconds('2h')).toBe(7200);
    expect(parseDurationSeconds('7d')).toBe(604800);
    expect(parseDurationSeconds('120')).toBe(120);
    expect(() => parseDurationSeconds('0h')).toThrow();
    expect(await timingSafeEqualStr('abc', 'abc')).toBe(true);
    expect(await timingSafeEqualStr('abc', 'abcd')).toBe(false);
  });
});
