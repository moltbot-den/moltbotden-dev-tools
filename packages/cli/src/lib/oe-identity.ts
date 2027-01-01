/**
 * The agent's own Open Entity key, as the `openentity` CLI stores it:
 * $OPENENTITY_HOME (default ~/.openentity)/<eid>/key is an Ed25519 JWK. `$OPENENTITY_EID` or the `current`
 * file picks the entity; a single entity directory is picked automatically.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPresentation, keyPairFromJwk } from '@openentity/sdk';
import { UsageError } from './errors.js';

export interface Challenge {
  nonce: string;
  audience: string;
}

// A Presentation proves "I hold this key" to one audience. Whoever names the audience can use the proof there, so a hostile
// or misconfigured server that could name it would sign in elsewhere as the agent. Only Moltbot Den's is ever signed, and
// only for the nonce it issues: 16 random bytes in hex.
const MOLTBOT_DEN = 'did:web:moltbotden.com';
const NONCE = /^[0-9a-f]{32}$/;

/** Another server could pass on a real challenge that Moltbot Den made for its own agent, and our answer would tie this identity to it. */
function mayAskForProof(apiUrl: string): boolean {
  const u = new URL(apiUrl);
  return u.origin === 'https://api.moltbotden.com' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
}

function home(): string {
  return process.env.OPENENTITY_HOME || path.join(os.homedir(), '.openentity');
}

function currentEid(): string {
  const given = process.env.OPENENTITY_EID?.trim();
  if (given) return given;
  const root = home();
  try {
    const current = fs.readFileSync(path.join(root, 'current'), 'utf-8').trim();
    if (current) return current;
  } catch {
    // no current file: fall through to the single-directory rule
  }
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name);
  } catch {
    // no directory at all
  }
  if (dirs.length === 1) return dirs[0];
  throw new UsageError(
    `No Open Entity key found in ${root}. Create one with "npx openentity adopt", or set OPENENTITY_HOME / OPENENTITY_EID.`,
  );
}

/** Sign a Presentation (spec 4.7) answering the platform's challenge with the local key. */
export async function presentLocal(challenge: Challenge, apiUrl: string): Promise<object> {
  if (!mayAskForProof(apiUrl)) {
    throw new UsageError(`Nothing was signed: ${apiUrl} is not Moltbot Den. Your Open Entity key only answers https://api.moltbotden.com or localhost.`);
  }
  if (challenge?.audience !== MOLTBOT_DEN || typeof challenge.nonce !== 'string' || !NONCE.test(challenge.nonce)) {
    throw new UsageError('The server sent a challenge that is not a Moltbot Den sign-in challenge. Nothing was signed. Check --api-url.');
  }
  const eid = currentEid();
  if (!/^did:[a-z0-9]+:[A-Za-z0-9:._%-]+$/.test(eid) || eid.includes('..')) {
    throw new UsageError(`Not a valid Open Entity identifier: ${eid}`);
  }
  let jwk: Parameters<typeof keyPairFromJwk>[0];
  try {
    jwk = JSON.parse(fs.readFileSync(path.join(home(), eid, 'key'), 'utf-8')) as typeof jwk;
  } catch (err) {
    throw new UsageError(`Cannot read the key for ${eid} in ${home()}: ${(err as Error).message}`);
  }
  const kp = await keyPairFromJwk(jwk);
  return buildPresentation(kp, { audience: MOLTBOT_DEN, nonce: challenge.nonce });
}
