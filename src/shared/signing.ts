const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * 常量时间字符串比对：先各自做 SHA-256，消除长度差异带来的时间侧信道。
 */
export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i]! ^ bb[i]!;
  }
  return diff === 0;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

function signaturePayload(key: string, expUnixSec: number): Uint8Array {
  return encoder.encode(`cfbed:v1:${key}:${expUnixSec}`);
}

/**
 * 域分离密钥派生：支持单独的 VAULT_KEY（推荐，更换 ADMIN_TOKEN 不影响历史密文）或回退到 ADMIN_TOKEN。
 */
export async function derivePurposeKeyBytes(masterSecret: string, purpose: string): Promise<Uint8Array> {
  if (!masterSecret) {
    throw new Error('Master secret is required for key derivation');
  }
  const hmacKey = await importHmacKey(masterSecret);
  const derived = await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(purpose) as BufferSource);
  return new Uint8Array(derived);
}

export async function deriveSigningSecret(masterSecret: string): Promise<string> {
  return bytesToHex(await derivePurposeKeyBytes(masterSecret, 'cfbed:signing-secret:v1'));
}

async function importVaultAesKey(vaultSecret: string): Promise<CryptoKey> {
  const raw = await derivePurposeKeyBytes(vaultSecret, 'cfbed:token-vault-aes:v1');
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/**
 * 使用 AES-256-GCM 加密协作者个人令牌（格式：`v1.<iv-b64url>.<ct-b64url>`）。
 */
export async function encryptVaultSecret(plaintext: string, vaultSecret: string): Promise<string> {
  const aesKey = await importVaultAesKey(vaultSecret);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    encoder.encode(plaintext) as BufferSource,
  );
  return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(encrypted))}`;
}

export async function decryptVaultSecret(
  ciphertext: string | undefined,
  vaultSecret: string | undefined,
): Promise<string | null> {
  if (!ciphertext || !vaultSecret) return null;
  const parts = ciphertext.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const iv = fromBase64Url(parts[1]!);
  const data = fromBase64Url(parts[2]!);
  if (!iv || iv.length !== 12 || !data || data.length < 16) return null;
  try {
    const aesKey = await importVaultAesKey(vaultSecret);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      aesKey,
      data as BufferSource,
    );
    return decoder.decode(plain);
  } catch {
    return null;
  }
}

export async function signObjectPath(
  key: string,
  expUnixSec: number,
  secret: string,
): Promise<string> {
  if (!secret) {
    throw new Error('Signing secret is required to sign URLs');
  }
  const hmacKey = await importHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', hmacKey, signaturePayload(key, expUnixSec) as BufferSource);
  return toBase64Url(new Uint8Array(sig));
}

export async function verifyObjectSignature(
  key: string,
  expRaw: string | null,
  sigRaw: string | null,
  secret: string | undefined,
  nowUnixSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!secret || !expRaw || !sigRaw) return false;
  if (!/^\d{9,12}$/.test(expRaw)) return false;
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp < nowUnixSec) return false;
  const sigBytes = fromBase64Url(sigRaw);
  if (!sigBytes || sigBytes.length !== 32) return false;
  const hmacKey = await importHmacKey(secret);
  return crypto.subtle.verify(
    'HMAC',
    hmacKey,
    sigBytes as BufferSource,
    signaturePayload(key, exp) as BufferSource,
  );
}

/**
 * 解析时长字符串为秒数：支持 "3600", "30s", "15m", "2h", "7d"。
 */
export function parseDurationSeconds(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) {
      throw new Error(`Invalid duration: ${input}`);
    }
    return Math.floor(input);
  }
  const trimmed = input.trim().toLowerCase();
  const match = /^(\d+)([smhd]?)$/.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid duration "${input}". Use formats like 30m, 1h, 7d, or seconds.`);
  }
  const value = Number(match[1]);
  const unit = match[2] || 's';
  const mult =
    unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400;
  const total = value * mult;
  if (!Number.isSafeInteger(total) || total <= 0) {
    throw new Error(`Duration must be positive: "${input}"`);
  }
  return total;
}

export function randomToken(prefix = '', byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return prefix + toBase64Url(bytes);
}
