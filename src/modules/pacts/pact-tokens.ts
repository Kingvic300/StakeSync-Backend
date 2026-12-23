import { Injectable } from '@nestjs/common';
import { sha256Hex } from '../../common/crypto.js';
import { CryptoService } from '../../core/crypto.service.js';

/**
 * Links in pact emails. A token is a keyed hash of the row it opens, so later emails can carry the
 * same link while the database keeps only the token's own hash.
 */
@Injectable()
export class PactTokens {
  constructor(private readonly crypto: CryptoService) {}

  partner(partnerId: string) {
    return this.crypto.hmac(`pact:partner:${partnerId}`);
  }

  checkIn(checkInId: string) {
    return this.crypto.hmac(`pact:check-in:${checkInId}`);
  }
}

export const tokenHash = (token: string) => sha256Hex(token);
