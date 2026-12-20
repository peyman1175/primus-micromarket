import crypto from 'crypto';
import { ethers } from 'ethers';

// Stateless nonce handling for serverless: the backend generates a secret
// 32-byte nonce, returns only its keccak256 hash (for createMarket) plus an
// AES-256-GCM encrypted blob. The browser stores the blob; at resolve time
// it sends the blob back and the backend decrypts it. The plaintext nonce
// never reaches the browser, and the on-chain nonceHash binds the proof.

function key() {
  const secret = process.env.NONCE_ENCRYPTION_KEY;
  if (!secret || secret.length < 32 || secret.startsWith('CHANGE_ME')) {
    throw new Error('NONCE_ENCRYPTION_KEY missing or too short (server env)');
  }
  return crypto.createHash('sha256').update(secret).digest();
}

export function prepareNonce() {
  const nonce = crypto.randomBytes(32);
  const nonceHex = '0x' + nonce.toString('hex');
  const nonceHash = ethers.keccak256(nonceHex);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(nonce), cipher.final()]);
  const tag = cipher.getAuthTag();
  const blob = Buffer.concat([iv, tag, enc]).toString('base64url');
  return { nonceHash, blob };
}

export function openNonce(blob) {
  if (typeof blob !== 'string' || blob.length > 512) throw new Error('bad blob');
  const buf = Buffer.from(blob, 'base64url');
  if (buf.length !== 12 + 16 + 32) throw new Error('bad blob length');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  const nonce = Buffer.concat([decipher.update(enc), decipher.final()]);
  return '0x' + nonce.toString('hex');
}
