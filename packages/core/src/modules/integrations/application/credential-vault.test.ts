import { describe, expect, it } from 'vitest';
import { uuidv7 } from '../../../database/uuidv7.js';
import { FieldCrypto, FieldCryptoError } from '../../../security/field-crypto.js';
import { CredentialVault } from './credential-vault.js';

const key1 = Buffer.alloc(32, 7);
const key2 = Buffer.alloc(32, 9);
const v1 = new CredentialVault(new FieldCrypto(new Map([[1, key1]]), 1));
const v2 = new CredentialVault(
  new FieldCrypto(
    new Map([
      [1, key1],
      [2, key2],
    ]),
    2,
  ),
);
const ws = uuidv7();
const conn = uuidv7();
const secret = 'hunter-key-0123456789abcdef';

describe('CredentialVault', () => {
  it('round-trips, never stores the plaintext and exposes only the last 4 characters', () => {
    const sealed = v1.seal(ws, conn, secret);
    expect(sealed.keyVersion).toBe(1);
    expect(sealed.hint).toBe('cdef');
    expect(Buffer.from(sealed.bytes).toString('utf8')).not.toContain(secret);
    expect(v1.open(ws, conn, sealed.bytes)).toBe(secret);
  });

  it('refuses ciphertext moved to another row or workspace (AAD)', () => {
    const sealed = v1.seal(ws, conn, secret);
    expect(() => v1.open(ws, uuidv7(), sealed.bytes)).toThrow(FieldCryptoError);
    expect(() => v1.open(uuidv7(), conn, sealed.bytes)).toThrow(FieldCryptoError);
  });

  it('re-seals under the active key version on rotation', () => {
    const old = v1.seal(ws, conn, secret);
    const resealed = v2.reseal(ws, conn, old.bytes);
    expect(resealed.keyVersion).toBe(2);
    expect(v2.activeKeyVersion).toBe(2);
    expect(v2.open(ws, conn, resealed.bytes)).toBe(secret);
    expect(() => v1.open(ws, conn, resealed.bytes)).toThrow(FieldCryptoError);
  });
});

describe('uuidv7', () => {
  it('produces time-ordered RFC 9562 version 7 ids', () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_000_001);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
    expect(a.slice(0, 13).replace('-', '')).toBe(
      (1_700_000_000_000).toString(16).padStart(12, '0'),
    );
  });
});
