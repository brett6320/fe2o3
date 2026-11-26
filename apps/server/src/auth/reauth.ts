import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { verifySync } from 'otplib';
import { z } from 'zod';
import { users } from '../db/schema.js';
import { decryptSecret, verifyPassword } from './crypto.js';

/** Proof of possession of an existing credential: the current password or a current TOTP code. */
export const reauthSchema = z.object({
  password: z.string().max(1024).optional(),
  code: z.string().min(6).max(8).optional(),
});
export type Reauth = z.infer<typeof reauthSchema>;

export async function verifyReauth(
  app: FastifyInstance,
  userId: string,
  proof: Reauth,
): Promise<boolean> {
  const [user] = await app.db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) return false;
  if (proof.password && (await verifyPassword(user.passwordHash, proof.password))) return true;
  if (proof.code && user.totpEnabled && user.totpSecretEnc) {
    const secret = decryptSecret(user.totpSecretEnc, app.config.keyring);
    return verifySync({ secret, token: proof.code, epochTolerance: 1 }).valid;
  }
  return false;
}

export const reauthFailure = {
  statusCode: 403,
  error: 'Forbidden',
  message: 'Re-authentication required: provide your current password or a current TOTP code',
};
