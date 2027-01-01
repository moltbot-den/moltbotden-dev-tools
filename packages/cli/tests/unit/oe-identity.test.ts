import { describe, expect, it } from 'vitest';
import { presentLocal } from '../../src/lib/oe-identity.js';

// A hostile --api-url can pass on a real challenge that Moltbot Den issued for the attacker's own agent: the shape is
// right, so only the address tells them apart. Signing it would tie the victim's identity to that agent.
describe('presentLocal', () => {
  const real = { nonce: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', audience: 'did:web:moltbotden.com' };

  it.each([
    'https://api.moltbotden.com.evil.example',
    'https://evil.example',
    'http://api.moltbotden.com',
    'https://localhost.evil.example',
    'https://api.moltbotden.com@evil.example',
  ])('signs nothing for %s', async (url) => {
    await expect(presentLocal(real, url)).rejects.toThrow('is not Moltbot Den');
  });

  it.each(['https://api.moltbotden.com', 'https://api.moltbotden.com/', 'http://127.0.0.1:8000', 'http://localhost:8000'])(
    'goes on to the key for %s',
    async (url) => {
      process.env.OPENENTITY_HOME = '/nonexistent';
      await expect(presentLocal(real, url)).rejects.toThrow(/No Open Entity key|Cannot read the key/);
      delete process.env.OPENENTITY_HOME;
    },
  );
});
