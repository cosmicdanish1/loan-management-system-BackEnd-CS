import { isClientNoise } from '../../../src/modules/alerts/alert.service';

describe('isClientNoise', () => {
  it.each([
    'Warning: [antd: Modal] `destroyOnClose` is deprecated.',
    'Encountered two children with the same key, `%s`.',
    '[vite] Failed to reload /src/x.tsx',
    'API GET /backup/list → 500 (43ms)',
    'API POST /loans → 403 (12ms)',
  ])('ignores %s', (m) => expect(isClientNoise(m)).toBe(true));

  it.each([
    'TypeError: Cannot read properties of undefined (reading \'id\')',
    'Network Error',
    'ChunkLoadError: Loading chunk 12 failed',
  ])('keeps the real crash %s', (m) => expect(isClientNoise(m)).toBe(false));
});
