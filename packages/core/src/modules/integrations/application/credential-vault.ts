import { Injectable } from '@nestjs/common';
import { FieldCrypto } from '../../../security/field-crypto.js';
import { secretHint } from '../domain/index.js';

export interface SealedCredential {
  bytes: Uint8Array<ArrayBuffer>;
  keyVersion: number;
  /** Last 4 characters, the only part ever shown. */
  hint: string;
}

const FIELD = 'credentials_encrypted';

/**
 * The credential vault (ADR-0021, ADR-0044): AES-256-GCM through FieldCrypto with
 * AAD = workspace ‖ connection id ‖ column, so a ciphertext copied to another row or tenant
 * fails to decrypt. Plaintext exists only in memory, on the way to a provider; it is never
 * returned by the API, logged, or put in a job payload.
 */
@Injectable()
export class CredentialVault {
  constructor(private readonly crypto: FieldCrypto) {}

  seal(workspaceId: string, connectionId: string, secret: string): SealedCredential {
    const bytes = this.crypto.encryptToBytes(secret, {
      workspaceId,
      rowId: connectionId,
      field: FIELD,
    });
    return { bytes, keyVersion: this.crypto.keyVersionOf(bytes), hint: secretHint(secret) };
  }

  open(workspaceId: string, connectionId: string, bytes: Uint8Array): string {
    return this.crypto.decryptFromBytes(bytes, { workspaceId, rowId: connectionId, field: FIELD });
  }

  get activeKeyVersion(): number {
    return this.crypto.currentVersion;
  }

  /** Re-encrypts under the active key version (key rotation, ADR-0021). */
  reseal(workspaceId: string, connectionId: string, bytes: Uint8Array): SealedCredential {
    return this.seal(workspaceId, connectionId, this.open(workspaceId, connectionId, bytes));
  }
}
