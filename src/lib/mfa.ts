import {
  getMultiFactorResolver,
  multiFactor,
  MultiFactorError,
  MultiFactorResolver,
  TotpMultiFactorGenerator,
  TotpSecret,
  User
} from 'firebase/auth';
import QRCode from 'qrcode';
import { auth } from '../firebase';
import { TenantMember } from '../types';

const ISSUER = 'NurseryOS';

/** Every nursery member must use two-step login. */
export function memberRequiresMfa(member: Pick<TenantMember, 'role' | 'roles'> | null): boolean {
  return !!member;
}

/** Drop an authenticator app when this nursery's seller-console switch is off. */
export async function clearMfaWhenNurseryDisabled(user: User): Promise<void> {
  if (!hasTotpEnrolled(user)) return;
  const token = await user.getIdToken();
  const res = await fetch('/api/security/clear-disabled-mfa', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) return;
  await user.reload();
}

export function hasTotpEnrolled(user: User): boolean {
  return multiFactor(user).enrolledFactors.some(
    (f) => f.factorId === TotpMultiFactorGenerator.FACTOR_ID
  );
}

export interface TotpEnrollment {
  secret: TotpSecret;
  secretKey: string;
  otpauthUrl: string;
  qrDataUrl: string;
}

export async function startTotpEnrollment(user: User): Promise<TotpEnrollment> {
  const session = await multiFactor(user).getSession();
  const secret = await TotpMultiFactorGenerator.generateSecret(session);
  const otpauthUrl = secret.generateQrCodeUrl(user.email || 'account', ISSUER);
  const qrDataUrl = await QRCode.toDataURL(otpauthUrl, { margin: 1, width: 220 });
  return { secret, secretKey: secret.secretKey, otpauthUrl, qrDataUrl };
}

export async function finishTotpEnrollment(
  user: User,
  enrollment: TotpEnrollment,
  code: string
): Promise<void> {
  const assertion = TotpMultiFactorGenerator.assertionForEnrollment(
    enrollment.secret,
    code.replace(/\s+/g, '')
  );
  await multiFactor(user).enroll(assertion, 'Authenticator app');
}

/** New accounts skip the verification email. An email change after the authenticator is on still has to be confirmed. */
export async function confirmSignupEmail(user: User): Promise<void> {
  const token = await user.getIdToken();
  const res = await fetch('/api/security/confirm-signup-email', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Could not finish account setup.');
  }
  await user.reload();
  await user.getIdToken(true);
}

export async function sendVerificationEmail(user: User): Promise<void> {
  const token = await user.getIdToken();
  const res = await fetch('/api/security/send-email-verification', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; alreadyVerified?: boolean };
  if (!res.ok) {
    throw new Error(data.error || 'Could not send the verification email.');
  }
  if (data.alreadyVerified) await user.reload();
}

export function isMfaRequiredError(err: unknown): err is MultiFactorError {
  return (err as { code?: string })?.code === 'auth/multi-factor-auth-required';
}

export function mfaResolverFor(err: MultiFactorError): MultiFactorResolver {
  return getMultiFactorResolver(auth, err);
}

export async function resolveSignInWithTotp(resolver: MultiFactorResolver, code: string): Promise<User> {
  const hint = resolver.hints.find((h) => h.factorId === TotpMultiFactorGenerator.FACTOR_ID);
  if (!hint) throw new Error('No authenticator app is set up for this account.');
  const assertion = TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code.replace(/\s+/g, ''));
  const cred = await resolver.resolveSignIn(assertion);
  return cred.user;
}
