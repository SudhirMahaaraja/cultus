import type { SupabaseClient } from '@supabase/supabase-js';

export const SIGNED_URL_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export interface StorageTarget {
  bucket: string;
  path: string;
}

interface MediaFieldPair {
  pathKey: 'image_path' | 'image_back_path';
  urlKey: 'image_url' | 'image_back_url';
  optional?: boolean;
}

const MEDIA_FIELDS: MediaFieldPair[] = [
  { pathKey: 'image_path', urlKey: 'image_url' },
  { pathKey: 'image_back_path', urlKey: 'image_back_url', optional: true },
];

const SUPABASE_OBJECT_PATH_RE =
  /^\/storage\/v1\/(?:object|render\/image)\/(?:sign|public|authenticated)\/([^/]+)\/(.+)$/;

/** Extract bucket and object path from a Supabase Storage URL, or null for non-Supabase URLs. */
export function parseSupabaseStorageUrl(rawUrl?: string | null): StorageTarget | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const match = parsed.pathname.match(SUPABASE_OBJECT_PATH_RE);
    if (!match) return null;
    const path = decodeURIComponent(match[2]).replace(/^\/+/, '');
    if (!path) return null;
    return {
      bucket: decodeURIComponent(match[1]),
      path,
    };
  } catch {
    return null;
  }
}

/** Return true when a Supabase signed URL carries a JWT whose exp claim has passed. */
export function isExpiredSignedUrl(
  rawUrl?: string | null,
  nowSeconds = Math.floor(Date.now() / 1000)
): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (!parsed.pathname.includes('/storage/v1/') || !parsed.pathname.includes('/sign/')) {
      return false;
    }
    const token = parsed.searchParams.get('token');
    if (!token) return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      exp?: unknown;
    };
    return typeof payload.exp === 'number' && payload.exp <= nowSeconds;
  } catch {
    return false;
  }
}

/** Determine the Supabase Storage bucket and path from a stored path and/or URL. */
export function resolveStorageTarget(
  rawPath: string | null | undefined,
  rawUrl: string | null | undefined,
  defaultBucket: string
): StorageTarget | null {
  const parsedUrl = parseSupabaseStorageUrl(rawUrl);
  const cleanPath = typeof rawPath === 'string' ? rawPath.trim().replace(/^\/+/, '') : '';
  if (cleanPath) {
    const bucket = parsedUrl?.bucket || defaultBucket;
    const path =
      parsedUrl && cleanPath === `${parsedUrl.bucket}/${parsedUrl.path}`
        ? parsedUrl.path
        : cleanPath;
    return { bucket, path };
  }
  return parsedUrl;
}

async function signBucketTargets(
  supabaseClient: SupabaseClient,
  bucket: string,
  paths: string[],
  signedMap: Map<string, string>
): Promise<void> {
  const missingPaths = new Set(paths);

  try {
    const { data, error } = await supabaseClient.storage
      .from(bucket)
      .createSignedUrls(paths, SIGNED_URL_TTL_SECONDS);

    if (!error && Array.isArray(data)) {
      data.forEach((entry, index) => {
        const path = entry.path || paths[index];
        if (!entry.error && entry.signedUrl && path) {
          signedMap.set(`${bucket}:${path}`, entry.signedUrl);
          missingPaths.delete(path);
          if (paths[index]) {
            signedMap.set(`${bucket}:${paths[index]}`, entry.signedUrl);
            missingPaths.delete(paths[index]);
          }
        }
      });
    } else if (error) {
      console.warn(`Batch createSignedUrls failed for bucket "${bucket}":`, error.message);
    }
  } catch (err) {
    console.warn(`Batch createSignedUrls threw for bucket "${bucket}":`, err);
  }

  if (missingPaths.size === 0) return;

  await Promise.all(
    Array.from(missingPaths).map(async (path) => {
      try {
        const { data, error } = await supabaseClient.storage
          .from(bucket)
          .createSignedUrl(path, SIGNED_URL_TTL_SECONDS);
        if (!error && data?.signedUrl) {
          signedMap.set(`${bucket}:${path}`, data.signedUrl);
        } else if (error) {
          console.warn(`createSignedUrl failed for "${bucket}/${path}":`, error.message);
        }
      } catch (err) {
        console.warn(`createSignedUrl threw for "${bucket}/${path}":`, err);
      }
    })
  );
}

/** Resolve fresh signed URLs for all garment image fields across a list of records. */
export async function resolveGarmentsMediaUrls<T extends Record<string, any>>(
  items: T[],
  supabaseClient: SupabaseClient,
  defaultBucket: string
): Promise<T[]> {
  if (items.length === 0) return [];

  const targetsByBucket = new Map<string, Set<string>>();

  for (const item of items) {
    for (const field of MEDIA_FIELDS) {
      const rawPath = item[field.pathKey] as string | null | undefined;
      const rawUrl = item[field.urlKey] as string | null | undefined;
      if (field.optional && !rawPath && !rawUrl) continue;

      const target = resolveStorageTarget(rawPath, rawUrl, defaultBucket);
      if (!target) continue;

      let bucketPaths = targetsByBucket.get(target.bucket);
      if (!bucketPaths) {
        bucketPaths = new Set<string>();
        targetsByBucket.set(target.bucket, bucketPaths);
      }
      bucketPaths.add(target.path);
    }
  }

  const signedMap = new Map<string, string>();
  await Promise.all(
    Array.from(targetsByBucket.entries()).map(([bucket, pathSet]) =>
      signBucketTargets(supabaseClient, bucket, Array.from(pathSet), signedMap)
    )
  );

  return items.map((item) => {
    const updated: Record<string, any> = { ...item };

    for (const field of MEDIA_FIELDS) {
      const rawPath = item[field.pathKey] as string | null | undefined;
      const rawUrl = item[field.urlKey] as string | null | undefined;
      if (field.optional && !rawPath && !rawUrl) continue;

      const target = resolveStorageTarget(rawPath, rawUrl, defaultBucket);
      if (!target) {
        updated[field.urlKey] = rawUrl || '';
        continue;
      }

      const freshUrl = signedMap.get(`${target.bucket}:${target.path}`);
      if (freshUrl) {
        updated[field.urlKey] = freshUrl;
      } else {
        // Avoid returning expired signed URLs that trigger failed browser network requests.
        updated[field.urlKey] = isExpiredSignedUrl(rawUrl) ? '' : rawUrl || '';
      }
    }

    return updated as T;
  });
}

/** Resolve fresh signed URLs for a single garment record. */
export async function resolveGarmentMediaUrls<T extends Record<string, any>>(
  item: T,
  supabaseClient: SupabaseClient,
  defaultBucket: string
): Promise<T> {
  const [resolved] = await resolveGarmentsMediaUrls([item], supabaseClient, defaultBucket);
  return resolved;
}
