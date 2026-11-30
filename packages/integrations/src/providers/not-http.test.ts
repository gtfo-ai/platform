/**
 * The `NOT_HTTP_PROVIDERS` exemption is closed (TD-039 decision 7): it holds `smtp` alone, each
 * entry is a real provider directory, and each says why — so the HTTP censuses cannot be skipped by
 * adding a name here.
 */
import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NOT_HTTP_PROVIDERS } from './not-http.js';

const PROVIDER_DIRECTORIES: readonly string[] = readdirSync(new URL('.', import.meta.url), {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

describe('the providers that make no HTTP request', () => {
  it('is smtp alone — any other entry is refused', () => {
    expect([...NOT_HTTP_PROVIDERS.keys()]).toEqual(['smtp']);
  });

  it('names only provider directories that exist, each with its reason', () => {
    for (const [provider, reason] of NOT_HTTP_PROVIDERS) {
      expect(PROVIDER_DIRECTORIES, provider).toContain(provider);
      expect(reason.length, provider).toBeGreaterThan(40);
    }
  });
});
