import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  SIGNED_URL_TTL_SECONDS,
  isExpiredSignedUrl,
  parseSupabaseStorageUrl,
  resolveGarmentMediaUrls,
  resolveGarmentsMediaUrls,
  resolveStorageTarget,
} from '../src/utils/storageUrls';

function makeSignedUrl(bucket: string, path: string, exp: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS512' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ url: `${bucket}/${path}`, scope: 'download', exp })
  ).toString('base64url');
  return `https://example.supabase.co/storage/v1/object/sign/${bucket}/${path}?token=${header}.${payload}.sig`;
}

describe('storageUrls', () => {
  it('detects expired vs valid Supabase signed URLs', () => {
    const expired = makeSignedUrl('garment-images', 'uploads/shirt.png', 1794831983);
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const valid = makeSignedUrl('garment-images', 'uploads/shirt.png', futureExp);

    assert.equal(isExpiredSignedUrl(expired, 1794831984), true);
    assert.equal(isExpiredSignedUrl(valid), false);
    assert.equal(isExpiredSignedUrl('https://cdn.example.com/shirt.png'), false);
    assert.equal(isExpiredSignedUrl(null), false);
  });

  it('parses Supabase object and render URLs into bucket and decoded path', () => {
    assert.deepEqual(
      parseSupabaseStorageUrl(
        'https://example.supabase.co/storage/v1/object/sign/garment-images/uploads/my%20shirt.png?token=abc'
      ),
      { bucket: 'garment-images', path: 'uploads/my shirt.png' }
    );

    assert.deepEqual(
      parseSupabaseStorageUrl(
        'https://example.supabase.co/storage/v1/object/public/wardrobe/items/jacket.webp'
      ),
      { bucket: 'wardrobe', path: 'items/jacket.webp' }
    );

    assert.equal(parseSupabaseStorageUrl('https://images.example.com/look.jpg'), null);
  });

  it('resolves storage target from image_path or falls back to URL', () => {
    const url = makeSignedUrl('garment-images', 'uploads/123_top.png', 1000);
    assert.deepEqual(resolveStorageTarget('/uploads/123_top.png', url, 'garment-images'), {
      bucket: 'garment-images',
      path: 'uploads/123_top.png',
    });

    assert.deepEqual(
      resolveStorageTarget('garment-images/uploads/123_top.png', url, 'garment-images'),
      { bucket: 'garment-images', path: 'uploads/123_top.png' }
    );

    assert.deepEqual(resolveStorageTarget(null, url, 'garment-images'), {
      bucket: 'garment-images',
      path: 'uploads/123_top.png',
    });

    assert.equal(resolveStorageTarget(null, 'https://example.com/external.png', 'garment-images'), null);
  });

  it('re-signs expired signed URLs via batch createSignedUrls and preserves external URLs', async () => {
    const expired1 = makeSignedUrl('garment-images', 'uploads/top.png', 1000);
    const expired2 = makeSignedUrl('garment-images', 'uploads/shoes.png', 1000);
    const expiredBack = makeSignedUrl('garment-images', 'uploads/top_back.png', 1000);

    const batchCalls: Array<{ bucket: string; paths: string[]; ttl: number }> = [];

    const mockSupabase = {
      storage: {
        from(bucket: string) {
          return {
            async createSignedUrls(paths: string[], ttl: number) {
              batchCalls.push({ bucket, paths, ttl });
              return {
                data: paths.map((p) => ({
                  error: null,
                  path: p,
                  signedURL: `/object/sign/${bucket}/${p}?token=fresh`,
                  signedUrl: `https://example.supabase.co/storage/v1/object/sign/${bucket}/${p}?token=fresh`,
                })),
                error: null,
              };
            },
            async createSignedUrl() {
              throw new Error('should not fall back when batch succeeds');
            },
          };
        },
      },
    } as unknown as SupabaseClient;

    const result = await resolveGarmentsMediaUrls(
      [
        {
          id: '1',
          image_path: 'uploads/top.png',
          image_url: expired1,
          image_back_path: 'uploads/top_back.png',
          image_back_url: expiredBack,
        },
        {
          id: '2',
          image_path: '',
          image_url: expired2,
        },
        {
          id: '3',
          image_path: '',
          image_url: 'https://cdn.example.com/loafers.png',
        },
      ],
      mockSupabase,
      'garment-images'
    );

    assert.equal(batchCalls.length, 1);
    assert.equal(batchCalls[0].ttl, SIGNED_URL_TTL_SECONDS);
    assert.deepEqual(batchCalls[0].paths.sort(), [
      'uploads/shoes.png',
      'uploads/top.png',
      'uploads/top_back.png',
    ]);

    assert.equal(
      result[0].image_url,
      'https://example.supabase.co/storage/v1/object/sign/garment-images/uploads/top.png?token=fresh'
    );
    assert.equal(
      result[0].image_back_url,
      'https://example.supabase.co/storage/v1/object/sign/garment-images/uploads/top_back.png?token=fresh'
    );
    assert.equal(
      result[1].image_url,
      'https://example.supabase.co/storage/v1/object/sign/garment-images/uploads/shoes.png?token=fresh'
    );
    assert.equal('image_back_url' in result[1], false);
    assert.equal(result[2].image_url, 'https://cdn.example.com/loafers.png');
  });

  it('falls back to createSignedUrl on batch failure and drops expired URL if signing still fails', async () => {
    const expired = makeSignedUrl('garment-images', 'uploads/missing.png', 1000);
    const valid = makeSignedUrl('garment-images', 'uploads/ok.png', Math.floor(Date.now() / 1000) + 3600);

    const mockSupabase = {
      storage: {
        from(bucket: string) {
          return {
            async createSignedUrls() {
              return { data: null, error: { message: 'batch unavailable' } };
            },
            async createSignedUrl(path: string) {
              if (path === 'uploads/ok.png') {
                return {
                  data: {
                    signedUrl: `https://example.supabase.co/storage/v1/object/sign/${bucket}/${path}?token=single_fresh`,
                  },
                  error: null,
                };
              }
              return { data: null, error: { message: 'Object not found' } };
            },
          };
        },
      },
    } as unknown as SupabaseClient;

    const missingResolved = await resolveGarmentMediaUrls(
      { id: '1', image_path: 'uploads/missing.png', image_url: expired },
      mockSupabase,
      'garment-images'
    );
    const okResolved = await resolveGarmentMediaUrls(
      { id: '2', image_path: 'uploads/ok.png', image_url: valid },
      mockSupabase,
      'garment-images'
    );

    assert.equal(missingResolved.image_url, '');
    assert.equal(
      okResolved.image_url,
      'https://example.supabase.co/storage/v1/object/sign/garment-images/uploads/ok.png?token=single_fresh'
    );
  });
});
