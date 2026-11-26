import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { generateSync } from 'otplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { users, webauthnCredentials } from '../src/db/schema.js';
import { buildTestApp } from './helpers.js';

const PASSWORD = 'longpassword1';

function cookieOf(res: { cookies: { name: string; value: string }[] }) {
  const c = res.cookies.find((c) => c.name === 'fe2o3_session');
  if (!c) throw new Error('no session cookie');
  return { fe2o3_session: c.value };
}

describe('MFA management requires re-auth and rejects API keys', () => {
  let app: FastifyInstance;
  let cookie: Record<string, string>;
  let userId: string;

  const userRow = async () => {
    const [u] = await app.db.select().from(users).where(eq(users.id, userId));
    if (!u) throw new Error('user missing');
    return u;
  };
  const post = (url: string, payload?: unknown, headers?: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: `/api/v1${url}`,
      ...(headers ? { headers } : { cookies: cookie }),
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  const secretOf = (otpauthUrl: string) => new URL(otpauthUrl).searchParams.get('secret') as string;

  beforeAll(async () => {
    app = await buildTestApp();
    const setup = await app.inject({
      method: 'POST',
      url: '/api/v1/setup',
      payload: {
        email: 'a@b.co',
        password: PASSWORD,
        orgName: 'T',
        orgSlug: 't',
        displayName: '',
      },
    });
    cookie = cookieOf(setup);
    userId = (await userRow2()).id;
  });

  async function userRow2() {
    const [u] = await app.db.select().from(users).where(eq(users.email, 'a@b.co'));
    if (!u) throw new Error('user missing');
    return u;
  }

  afterAll(async () => {
    await app.close();
  });

  it('TOTP enroll rejects a session with no / wrong proof and leaves state untouched', async () => {
    const before = await userRow();
    for (const payload of [{}, { password: 'wrong-password' }, { code: '123456' }]) {
      const res = await post('/profile/totp/enroll', payload);
      expect(res.statusCode).toBe(403);
    }
    const after = await userRow();
    expect(after.totpSecretEnc).toBe(before.totpSecretEnc);
    expect(after.totpEnabled).toBe(before.totpEnabled);
  });

  it('write/admin API keys cannot enroll TOTP, manage passkeys, or manage keys', async () => {
    const writeKey = (await post('/api-keys', { name: 'w', scope: 'write' })).json().token;
    const adminKey = (await post('/api-keys', { name: 'a', scope: 'admin' })).json();
    const bearer = { authorization: `Bearer ${writeKey}` };

    for (const [method, url, payload] of [
      ['POST', '/profile/totp/enroll', { password: PASSWORD }],
      ['POST', '/profile/totp/confirm', { code: '123456' }],
      ['POST', '/profile/totp/disable', { code: '123456' }],
      ['POST', '/profile/passkeys/options', { password: PASSWORD }],
      ['POST', '/profile/passkeys/verify', { response: {} }],
      ['DELETE', '/profile/passkeys/abc', { password: PASSWORD }],
      ['POST', '/api-keys', { name: 'escalate', scope: 'admin' }],
      ['DELETE', `/api-keys/${adminKey.id}`, undefined],
    ] as const) {
      const res = await app.inject({
        method,
        url: `/api/v1${url}`,
        headers: bearer,
        ...(payload ? { payload } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }

    // read-only listing is still allowed, and the escalation attempt minted nothing
    const list = await app.inject({ method: 'GET', url: '/api/v1/api-keys', headers: bearer });
    expect(list.statusCode).toBe(200);
    expect(list.json().map((k: { name: string }) => k.name)).not.toContain('escalate');
    expect((await userRow()).totpSecretEnc).toBeNull();
  });

  it('a session can still mint keys', async () => {
    const res = await post('/api-keys', { name: 'from-session', scope: 'write' });
    expect(res.statusCode).toBe(200);
  });

  it('enrolling does not disable or replace live MFA until the new code is confirmed', async () => {
    // first-time enrollment with the password
    const enroll1 = await post('/profile/totp/enroll', { password: PASSWORD });
    expect(enroll1.statusCode).toBe(200);
    expect((await userRow()).totpEnabled).toBe(false);
    expect((await userRow()).totpSecretEnc).toBeNull(); // secret only stored on confirm
    const secret1 = secretOf(enroll1.json().otpauthUrl);
    expect(
      (await post('/profile/totp/confirm', { code: generateSync({ secret: secret1 }) })).statusCode,
    ).toBe(200);
    const live = await userRow();
    expect(live.totpEnabled).toBe(true);

    // re-enroll with a TOTP code (no password) from the now MFA-complete session
    const enroll2 = await post('/profile/totp/enroll', { code: generateSync({ secret: secret1 }) });
    expect(enroll2.statusCode).toBe(200);
    const secret2 = secretOf(enroll2.json().otpauthUrl);
    expect(secret2).not.toBe(secret1);

    // MFA still on, still the old secret
    const mid = await userRow();
    expect(mid.totpEnabled).toBe(true);
    expect(mid.totpSecretEnc).toBe(live.totpSecretEnc);

    // an unconfirmed (or wrong-code) attempt does not swap the secret
    const bad = await post('/profile/totp/confirm', { code: '000000' });
    expect(bad.statusCode).toBe(400);
    expect((await userRow()).totpSecretEnc).toBe(live.totpSecretEnc);

    // confirming with the new secret swaps it
    const ok = await post('/profile/totp/confirm', { code: generateSync({ secret: secret2 }) });
    expect(ok.statusCode).toBe(200);
    const swapped = await userRow();
    expect(swapped.totpEnabled).toBe(true);
    expect(swapped.totpSecretEnc).not.toBe(live.totpSecretEnc);
  });

  it('confirm without a pending enrollment is rejected', async () => {
    const res = await post('/profile/totp/confirm', { code: '123456' });
    expect(res.statusCode).toBe(400);
  });

  it('passkey register and delete require re-auth', async () => {
    const noProof = await post('/profile/passkeys/options', {});
    expect(noProof.statusCode).toBe(403);
    const wrong = await post('/profile/passkeys/options', { password: 'nope' });
    expect(wrong.statusCode).toBe(403);
    const ok = await post('/profile/passkeys/options', { password: PASSWORD });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().challenge).toBeTruthy();

    const [cred] = await app.db
      .insert(webauthnCredentials)
      .values({
        userId,
        credentialId: 'cred-1',
        publicKey: 'AAAA',
        counter: 0,
        transports: [],
        name: 'test',
      })
      .returning();
    if (!cred) throw new Error('insert failed');

    const del = (payload?: object) =>
      app.inject({
        method: 'DELETE',
        url: `/api/v1/profile/passkeys/${cred.id}`,
        cookies: cookie,
        ...(payload ? { payload } : {}),
      });
    expect((await del()).statusCode).toBe(400); // fastify body validation: proof object required
    expect((await del({})).statusCode).toBe(403);
    expect((await del({ password: 'nope' })).statusCode).toBe(403);
    expect(await app.db.select().from(webauthnCredentials)).toHaveLength(1);

    expect((await del({ password: PASSWORD })).statusCode).toBe(200);
    expect(await app.db.select().from(webauthnCredentials)).toHaveLength(0);
  });
});
