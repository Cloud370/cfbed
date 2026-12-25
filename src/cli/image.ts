import { baseMime, detectMimeType } from '../shared/validation.js';
import { CliError } from './config.js';

export interface ImageTransformOptions {
  format?: 'webp' | 'avif';
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
}

export interface PreparedAsset {
  data: Uint8Array;
  filename: string;
  contentType: string;
  transformed: boolean;
  originalBytes: number;
  finalBytes: number;
}

const SKIP_TRANSFORM_MIMES = new Set([
  'image/svg+xml',
  'image/gif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

function replaceExtension(filename: string, newExt: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return `${filename}.${newExt}`;
  return `${filename.slice(0, dot)}.${newExt}`;
}

export async function maybeTransformImage(
  input: { data: Uint8Array; filename: string; contentType?: string },
  opts: ImageTransformOptions,
): Promise<PreparedAsset> {
  const originalBytes = input.data.byteLength;
  const detectedMime = input.contentType || detectMimeType(input.filename);
  const cleanMime = baseMime(detectedMime);

  const needsTransform = Boolean(
    opts.format || opts.maxWidth || opts.maxHeight || opts.quality !== undefined,
  );
  if (!needsTransform || !cleanMime.startsWith('image/') || SKIP_TRANSFORM_MIMES.has(cleanMime)) {
    return {
      data: input.data,
      filename: input.filename,
      contentType: detectedMime,
      transformed: false,
      originalBytes,
      finalBytes: originalBytes,
    };
  }

  let sharpFn: typeof import('sharp');
  try {
    const mod = await import('sharp');
    sharpFn = mod.default ?? (mod as unknown as typeof import('sharp'));
  } catch {
    throw new CliError(
      'Image compression requires "sharp". Install dependencies with `npm install` or omit --webp/--avif/--quality/--max-width.',
      2,
    );
  }

  const quality = Math.max(1, Math.min(100, Math.floor(opts.quality ?? 82)));
  let pipeline = sharpFn(Buffer.from(input.data)).rotate();

  if (opts.maxWidth || opts.maxHeight) {
    pipeline = pipeline.resize({
      width: opts.maxWidth,
      height: opts.maxHeight,
      fit: 'inside',
      withoutEnlargement: true,
    });
  }

  let outMime = cleanMime;
  let outName = input.filename;

  if (opts.format === 'webp') {
    pipeline = pipeline.webp({ quality });
    outMime = 'image/webp';
    outName = replaceExtension(input.filename, 'webp');
  } else if (opts.format === 'avif') {
    pipeline = pipeline.avif({ quality });
    outMime = 'image/avif';
    outName = replaceExtension(input.filename, 'avif');
  } else if (cleanMime === 'image/jpeg' || cleanMime === 'image/jpg') {
    pipeline = pipeline.jpeg({ quality, mozjpeg: true });
    outMime = 'image/jpeg';
  } else if (cleanMime === 'image/png') {
    pipeline = pipeline.png({ quality, compressionLevel: 9 });
    outMime = 'image/png';
  } else if (cleanMime === 'image/webp') {
    pipeline = pipeline.webp({ quality });
    outMime = 'image/webp';
  } else if (cleanMime === 'image/avif') {
    pipeline = pipeline.avif({ quality });
    outMime = 'image/avif';
  }

  const outBuf = await pipeline.toBuffer();
  return {
    data: new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength),
    filename: outName,
    contentType: outMime,
    transformed: true,
    originalBytes,
    finalBytes: outBuf.byteLength,
  };
}
