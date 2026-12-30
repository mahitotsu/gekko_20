import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { brand } from '../lib/brand.ts';
import { bumpCounter, getPasskey, passkeysOf, savePasskey } from './store.ts';


export const registrationOptions = (rpID: string, userId: string, name: string) =>
  generateRegistrationOptions({
    rpName: `${brand().name}（ダミー）`, rpID, userID: new TextEncoder().encode(userId), userName: name, userDisplayName: name, attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });

export async function finishRegistration(rpID: string, userId: string, challenge: string, response: RegistrationResponseJSON) {
  const v = await verifyRegistrationResponse({
    response, expectedChallenge: challenge, expectedOrigin: `https://${rpID}`, expectedRPID: rpID, requireUserVerification: true,
  });
  if (!v.verified || !v.registrationInfo) throw new Error('パスキーを登録できませんでした');
  const c = v.registrationInfo.credential;
  await savePasskey({
    credentialId: c.id, userId, publicKey: Buffer.from(c.publicKey).toString('base64url'), counter: c.counter, transports: c.transports,
  });
}

export async function authenticationOptions(rpID: string, challenge?: string, userId?: string) {
  const allow = userId ? await passkeysOf(userId) : undefined;
  return generateAuthenticationOptions({
    rpID, userVerification: 'required',
    challenge: challenge ? new Uint8Array(Buffer.from(challenge, 'base64url')) : undefined,
    allowCredentials: allow?.map((p) => ({ id: p.credentialId, transports: p.transports as any })),
  });
}

/** 署名を検証し、パスキーの持ち主を返す */
export async function verifyPasskey(rpID: string, challenge: string, response: AuthenticationResponseJSON): Promise<string> {
  const p = await getPasskey(response.id);
  if (!p) throw new Error('登録されていないパスキーです');
  const v = await verifyAuthenticationResponse({
    response, expectedChallenge: challenge, expectedOrigin: `https://${rpID}`, expectedRPID: rpID, requireUserVerification: true,
    credential: {
      id: p.credentialId, publicKey: new Uint8Array(Buffer.from(p.publicKey, 'base64url')), counter: p.counter,
      transports: p.transports as any,
    },
  });
  if (!v.verified) throw new Error('パスキーを確認できませんでした');
  await bumpCounter(p.credentialId, v.authenticationInfo.newCounter);
  return p.userId;
}
