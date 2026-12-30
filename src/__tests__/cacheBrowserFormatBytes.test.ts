import { describe, expect, test } from 'vitest';
import { CacheLib } from '../cache.js';
import { formatBytes } from '../../web-ui/src/components/formatBytes.js';

describe('cache browser byte formatting', () => {
  test('carries rounding across unit boundaries', () => {
    expect(formatBytes(1048570)).toBe('1023.99 KB');
    expect(formatBytes(1048571)).toBe('1 MB');
    expect(formatBytes(1048575)).toBe('1 MB');
    expect(formatBytes(1048576)).toBe('1 MB');
    expect(formatBytes(1073736581)).toBe('1023.99 MB');
    expect(formatBytes(1073736582)).toBe('1 GB');
    expect(formatBytes(1073741000)).toBe('1 GB');
    expect(formatBytes(1073741823)).toBe('1 GB');
    expect(formatBytes(1073741824)).toBe('1 GB');
    expect(formatBytes(1099511627775)).toBe('1 TB');
  });

  test('keeps ordinary values and handles larger units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1000)).toBe('1000 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(2147483648)).toBe('2 GB');
    expect(formatBytes(3 * 1024 ** 4)).toBe('3 TB');
  });

  test('formats a reachable cache entry size', () => {
    const key = 'format-bytes-boundary';
    try {
      CacheLib.set(key, 'x'.repeat(1048573));
      const entry = CacheLib.getAllEntries().find(item => item.key === key);
      expect(entry?.size).toBe(1048575);
      expect(formatBytes(entry!.size)).toBe('1 MB');
    } finally {
      CacheLib.delete(key);
    }
  });
});
