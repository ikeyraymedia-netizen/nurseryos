import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import express from 'express';
import type { DocumentReference } from 'firebase-admin/firestore';
import Stripe from 'stripe';
import {
  getAdminDb,
  getMemberRoles,
  hasAnyRole,
  isFirebaseAdminConfigured,
  verifyFirebaseIdToken
} from './firebaseAdmin';
import { cardFeeCents, cardFeePilotTenant, normalizeCardFeePercent } from '../src/lib/cardFee';
import { coveredInvoiceCents, decideStripeInvoicePayment } from '../src/lib/stripeDuplicatePayment';

interface StripeIntegration {
  provider: 'stripe';
  accountId: string;
  chargesEnabled: boolean;
  detailsSubmitted: boolean;
  payoutsEnabled: boolean;
  /** Stripe account type / controller dashboard — Express cannot use Treasury. */
  accountKind?: 'express' | 'custom' | 'controller';
  /** treasury capability: active | inactive | pending | unrequested */
  treasuryCapability?: string;
  financialAccountId?: string | null;
  financialAccountStatus?: string | null;
  connectedAt: string;
  connectedByUserId: string;
  updatedAt: string;
}

const BASE_CONNECT_CAPABILITIES = {
  card_payments: { requested: true },
  transfers: { requested: true },
  us_bank_account_ach_payments: { requested: true }
} as const;

const CONNECT_CAPABILITIES = {
  ...BASE_CONNECT_CAPABILITIES,
  treasury: { requested: true }
} as const;

const TREASURY_ACTIVATE_URL = 'https://dashboard.stripe.com/setup/treasury/activate';
const TREASURY_DASHBOARD_URL = 'https://dashboard.stripe.com/test/connect/financial-accounts';

function isUnknownTreasuryCapabilityError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '');
  return /unknown capability:\s*treasury/i.test(msg);
}

async function retrievePlatformAccount(stripe: Stripe): Promise<{
  id: string;
  name: string;
  livemode: boolean;
  country: string | null;
}> {
  const account = await stripe.accounts.retrieve();
  const name =
    String(account.settings?.dashboard?.display_name || '').trim() ||
    String(account.business_profile?.name || '').trim() ||
    String(account.email || '').trim() ||
    account.id;
  return {
    id: account.id,
    name,
    livemode: !requireStripeSecret().startsWith('sk_test_'),
    country: account.country || null
  };
}

function keyHint(): string {
  const key = requireStripeSecret();
  if (key.length < 12) return 'sk_…';
  return `${key.slice(0, 7)}…${key.slice(-4)}`;
}

function treasuryNotActivatedError(platform?: {
  id: string;
  name: string;
  livemode: boolean;
}): Error {
  const where = platform
    ? ` NurseryOS is using Stripe account ${platform.id} (${platform.name}, ${
        platform.livemode ? 'LIVE' : 'TEST'
      }, key ${keyHint()}).`
    : ` NurseryOS key: ${keyHint()}.`;
  return Object.assign(
    new Error(
      `Stripe Treasury is not activated for the API key NurseryOS is using (Unknown capability: treasury).${where} ` +
        `In Dashboard, switch into THAT same account/sandbox (Account ID must match), open ${TREASURY_ACTIVATE_URL}, ` +
        `activate Issuing & Treasury, confirm Connect → Stripe Treasury loads, then copy that sandbox’s Secret key into Railway STRIPE_SECRET_KEY and redeploy. ` +
        `Activating Treasury on a different sandbox/account will not work.`
    ),
    { status: 400, code: 'treasury_not_activated' }
  );
}

/** Cached probe — whether this secret key can request `treasury` on connected accounts. */
let treasuryAccessCache: { fingerprint: string; ok: boolean; at: number } | null = null;

async function platformHasTreasuryAccess(stripe: Stripe): Promise<boolean> {
  const fingerprint = requireStripeSecret().slice(0, 14);
  if (
    treasuryAccessCache &&
    treasuryAccessCache.fingerprint === fingerprint &&
    Date.now() - treasuryAccessCache.at < 60 * 1000
  ) {
    return treasuryAccessCache.ok;
  }

  let accountId: string | null = null;
  try {
    const account = await stripe.accounts.create({
      type: 'custom',
      country: 'US',
      capabilities: {
        transfers: { requested: true },
        treasury: { requested: true }
      },
      tos_acceptance: {
        date: Math.floor(Date.now() / 1000),
        ip: '127.0.0.1'
      },
      metadata: { nurseryos_probe: 'treasury' }
    });
    accountId = account.id;
    const treasuryState = String(
      (account.capabilities as Record<string, string | null> | undefined)?.treasury || ''
    );
    const ok = treasuryState === 'active' || treasuryState === 'pending' || treasuryState === 'inactive';
    treasuryAccessCache = { fingerprint, ok, at: Date.now() };
    return ok;
  } catch (err) {
    if (isUnknownTreasuryCapabilityError(err)) {
      treasuryAccessCache = { fingerprint, ok: false, at: Date.now() };
      return false;
    }
    // Don't treat unrelated errors as "treasury available" — probe again next time.
    console.warn('[stripe] treasury access probe inconclusive', err);
    treasuryAccessCache = { fingerprint, ok: false, at: Date.now() };
    return false;
  } finally {
    if (accountId) {
      try {
        await stripe.accounts.del(accountId);
      } catch {
        // ignore probe cleanup failures
      }
    }
  }
}

function appOrigin(): string {
  return (process.env.APP_URL || 'https://nurseryos.app').replace(/\/$/, '');
}

function requireStripeSecret(): string {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) {
    throw Object.assign(
      new Error(
        'Stripe is not configured. Set STRIPE_SECRET_KEY (and STRIPE_PUBLISHABLE_KEY / STRIPE_WEBHOOK_SECRET) on the server.'
      ),
      { status: 503 }
    );
  }
  return key;
}

let stripeClient: Stripe | null = null;
function getStripe(): Stripe {
  if (!stripeClient) {
    stripeClient = new Stripe(requireStripeSecret(), {
      apiVersion: '2025-02-24.acacia'
    });
  }
  return stripeClient;
}

export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim());
}

function integrationRef(tenantId: string) {
  return getAdminDb().doc(`tenants/${tenantId}/integrations/stripe`);
}

async function loadIntegration(tenantId: string): Promise<StripeIntegration | null> {
  const snap = await integrationRef(tenantId).get();
  if (!snap.exists) return null;
  return snap.data() as StripeIntegration;
}

/**
 * Sandbox-only: Express hosted onboarding forces SSN entry and rejects Stripe’s
 * own test IDs after auto-hyphenating. Create a Custom account fully verified
 * via API so Connect works without the hosted KYC form.
 */
async function createSandboxReadyAccount(
  stripe: Stripe,
  opts: {
    tenantId: string;
    tenantName: string;
    email?: string;
    ip: string;
    withTreasury: boolean;
  }
): Promise<Stripe.Account> {
  const { tenantId, tenantName, email, ip, withTreasury } = opts;
  const tosDate = Math.floor(Date.now() / 1000);
  const tosIp = ip || '127.0.0.1';
  const params: Stripe.AccountCreateParams = {
    type: 'custom',
    country: 'US',
    email: email || undefined,
    business_type: 'individual',
    capabilities: withTreasury
      ? { ...CONNECT_CAPABILITIES }
      : { ...BASE_CONNECT_CAPABILITIES },
    business_profile: {
      name: tenantName,
      mcc: '5261',
      url: 'https://accessible.stripe.com',
      product_description: `${tenantName} nursery wholesale and plant orders`
    },
    individual: {
      first_name: 'Jenny',
      last_name: 'Rosen',
      email: email || undefined,
      phone: '0000000000',
      id_number: '222222222',
      dob: { day: 1, month: 1, year: 1901 },
      address: {
        line1: 'address_full_match',
        city: 'South San Francisco',
        state: 'CA',
        postal_code: '94080',
        country: 'US'
      }
    },
    external_account: {
      object: 'bank_account',
      country: 'US',
      currency: 'usd',
      routing_number: '110000000',
      account_number: '000123456789',
      account_holder_name: 'Jenny Rosen',
      account_holder_type: 'individual'
    },
    tos_acceptance: {
      date: tosDate,
      ip: tosIp
    },
    metadata: {
      tenantId,
      nurseryos: '1',
      sandbox: '1',
      ...(withTreasury ? { treasury: '1' } : {})
    }
  };

  if (withTreasury) {
    params.settings = {
      treasury: {
        tos_acceptance: {
          date: tosDate,
          ip: tosIp
        }
      }
    };
  }

  return stripe.accounts.create(params);
}

async function fundSandboxFinancialAccount(
  stripe: Stripe,
  accountId: string,
  financialAccountId: string,
  amountCents = 100_000
): Promise<number | null> {
  try {
    const credit = await stripe.testHelpers.treasury.receivedCredits.create(
      {
        amount: amountCents,
        currency: 'usd',
        financial_account: financialAccountId,
        network: 'ach'
      },
      { stripeAccount: accountId }
    );
    return typeof credit.amount === 'number' ? credit.amount : amountCents;
  } catch (err) {
    console.warn('[stripe] sandbox FA fund failed', err);
    return null;
  }
}

function accountKindFromStripe(account: Stripe.Account): StripeIntegration['accountKind'] {
  if (account.type === 'express') return 'express';
  if (account.type === 'custom') return 'custom';
  const controller = account.controller as
    | { dashboard?: { type?: string }; type?: string }
    | undefined;
  if (controller?.dashboard?.type === 'express') return 'express';
  if (controller?.dashboard?.type === 'none') return 'controller';
  return 'custom';
}

async function ensureFinancialAccount(
  stripe: Stripe,
  accountId: string,
  existingId?: string | null
): Promise<{ id: string; status: string } | null> {
  if (existingId) {
    try {
      const fa = await stripe.treasury.financialAccounts.retrieve(existingId, {
        stripeAccount: accountId
      });
      return { id: fa.id, status: String(fa.status || 'open') };
    } catch (err) {
      console.warn('[stripe] financial account retrieve failed', err);
    }
  }

  const listed = await stripe.treasury.financialAccounts.list(
    { limit: 1 },
    { stripeAccount: accountId }
  );
  if (listed.data[0]) {
    return { id: listed.data[0].id, status: String(listed.data[0].status || 'open') };
  }

  const created = await stripe.treasury.financialAccounts.create(
    {
      supported_currencies: ['usd'],
      features: {
        financial_addresses: { aba: { requested: true } },
        inbound_transfers: { ach: { requested: true } },
        outbound_payments: { ach: { requested: true } },
        intra_stripe_flows: { requested: true }
      }
    },
    { stripeAccount: accountId }
  );
  return { id: created.id, status: String(created.status || 'open') };
}

function clientIp(req: Request): string {
  const forwarded = String(req.headers['x-forwarded-for'] || '');
  const first = forwarded.split(',')[0]?.trim();
  if (first) return first;
  return String(req.socket.remoteAddress || '127.0.0.1');
}

async function readBearerUid(req: Request): Promise<string> {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw Object.assign(new Error('Missing Authorization bearer token.'), { status: 401 });
  }
  const decoded = await verifyFirebaseIdToken(match[1]);
  return decoded.uid;
}

function stripeErrorText(err: unknown): string {
  const e = err as { code?: string; param?: string; message?: string };
  return [e.code, e.param, e.message].filter(Boolean).join(' ');
}

/** Components an account holder needs. Newer ones drop off if this API version rejects them. */
function dashboardComponents(
  disableUserAuth: boolean,
  includeNewer: boolean
): Stripe.AccountSessionCreateParams.Components {
  const accountFeatures: {
    disable_stripe_user_authentication?: boolean;
    external_account_collection: boolean;
  } = {
    external_account_collection: true
  };
  if (disableUserAuth) accountFeatures.disable_stripe_user_authentication = true;
  const payoutFeatures = {
    ...accountFeatures,
    edit_payout_schedule: true,
    standard_payouts: true
  };
  const components: Stripe.AccountSessionCreateParams.Components = {
    notification_banner: { enabled: true, features: accountFeatures },
    account_onboarding: { enabled: true, features: accountFeatures },
    account_management: { enabled: true, features: accountFeatures },
    payments: {
      enabled: true,
      features: {
        refund_management: true,
        dispute_management: true,
        capture_payments: true
      }
    },
    payouts: { enabled: true, features: payoutFeatures },
    payouts_list: { enabled: true },
    balances: { enabled: true, features: payoutFeatures },
    documents: { enabled: true }
  };
  if (includeNewer) {
    const extra = components as Stripe.AccountSessionCreateParams.Components & {
      disputes_list?: {
        enabled: boolean;
        features?: { dispute_management?: boolean; refund_management?: boolean };
      };
      payment_method_settings?: {
        enabled: boolean;
        features?: { disable_stripe_user_authentication?: boolean };
      };
    };
    extra.disputes_list = {
      enabled: true,
      features: { dispute_management: true, refund_management: true }
    };
    extra.payment_method_settings = {
      enabled: true,
      features: disableUserAuth ? { disable_stripe_user_authentication: true } : {}
    };
  }
  return components;
}

async function createDashboardAccountSession(
  stripe: Stripe,
  accountId: string,
  accountKind: StripeIntegration['accountKind']
) {
  const platformAuth = accountKind !== 'express';
  const tries = [
    dashboardComponents(platformAuth, true),
    dashboardComponents(platformAuth, false),
    dashboardComponents(false, false)
  ];
  let lastErr: unknown;
  for (const components of tries) {
    try {
      return await stripe.accountSessions.create({ account: accountId, components });
    } catch (err) {
      lastErr = err;
      const text = stripeErrorText(err);
      if (
        !/unknown parameter|parameter_unknown|disable_stripe_user_authentication|requirement_collection/i.test(
          text
        )
      ) {
        throw err;
      }
    }
  }
  throw lastErr;
}

async function assertStripeOwner(tenantId: string, uid: string) {
  const roles = await getMemberRoles(tenantId, uid);
  if (!hasAnyRole(roles, ['owner'])) {
    throw Object.assign(new Error('Only the nursery owner can use Stripe.'), {
      status: 403
    });
  }
}

async function assertStripeDashboard(tenantId: string, uid: string) {
  const roles = await getMemberRoles(tenantId, uid);
  if (!hasAnyRole(roles, ['owner', 'admin'])) {
    throw Object.assign(new Error('Only an owner or admin can open Stripe payments.'), {
      status: 403
    });
  }
}

async function assertCanEmailInvoices(tenantId: string, uid: string) {
  const roles = await getMemberRoles(tenantId, uid);
  if (!hasAnyRole(roles, ['owner', 'admin', 'office', 'sales'])) {
    throw Object.assign(new Error('You do not have permission to email invoices.'), {
      status: 403
    });
  }
}

function httpError(res: Response, err: any) {
  const status = typeof err?.status === 'number' ? err.status : 500;
  console.error('[stripe]', err);
  res.status(status).json({
    error: err?.message || 'Stripe request failed.'
  });
}

async function withAuth(req: Request, res: Response, fn: (uid: string) => Promise<void>) {
  try {
    const uid = await readBearerUid(req);
    await fn(uid);
  } catch (err: any) {
    httpError(res, err);
  }
}

async function refreshAccountStatus(tenantId: string, accountId: string, uid?: string) {
  const stripe = getStripe();
  const account = await stripe.accounts.retrieve(accountId);
  const existing = await loadIntegration(tenantId);
  const now = new Date().toISOString();
  const treasuryCapability = String(
    (account.capabilities as Record<string, string | null> | undefined)?.treasury || 'unrequested'
  );
  const kind = accountKindFromStripe(account);

  let financialAccountId = existing?.financialAccountId || null;
  let financialAccountStatus = existing?.financialAccountStatus || null;

  if (treasuryCapability === 'active') {
    try {
      const fa = await ensureFinancialAccount(stripe, accountId, financialAccountId);
      if (fa) {
        financialAccountId = fa.id;
        financialAccountStatus = fa.status;
      }
    } catch (err) {
      console.warn('[stripe] ensure financial account failed', err);
    }
  }

  const doc: StripeIntegration = {
    provider: 'stripe',
    accountId,
    chargesEnabled: Boolean(account.charges_enabled),
    detailsSubmitted: Boolean(account.details_submitted),
    payoutsEnabled: Boolean(account.payouts_enabled),
    accountKind: kind,
    treasuryCapability,
    financialAccountId,
    financialAccountStatus,
    connectedAt: existing?.connectedAt || now,
    connectedByUserId: existing?.connectedByUserId || uid || 'system',
    updatedAt: now
  };
  await integrationRef(tenantId).set(doc, { merge: true });
  return doc;
}

function checkoutAmountMeta(session: Stripe.Checkout.Session): {
  invoiceAmountCents?: number;
  cardFeeCents?: number;
} {
  const invoiceRaw = session.metadata?.invoiceAmountCents;
  const feeRaw = session.metadata?.cardFeeCents;
  const invoice = Number(invoiceRaw);
  const fee = Number(feeRaw);
  return {
    ...(invoiceRaw != null && invoiceRaw !== '' && Number.isFinite(invoice)
      ? { invoiceAmountCents: Math.round(invoice) }
      : {}),
    ...(feeRaw != null && feeRaw !== '' && Number.isFinite(fee)
      ? { cardFeeCents: Math.round(fee) }
      : {})
  };
}

function checkoutSessionIdsFromDoc(data: Record<string, any>): string[] {
  const listed = Array.isArray(data.stripeIssuedSessionIds)
    ? data.stripeIssuedSessionIds.map(String)
    : [];
  return [
    ...new Set(
      [String(data.stripeCheckoutSessionId || ''), String(data.stripeCardCheckoutSessionId || ''), ...listed]
        .map((id) => id.trim())
        .filter(Boolean)
    )
  ];
}

async function findOpenCheckout(
  accountId: string,
  sessionIds: string[],
  expectedCents: number
): Promise<{ id: string; url: string } | null> {
  const stripe = getStripe();
  const seen = new Set<string>();
  for (const raw of sessionIds) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    try {
      const existing = await stripe.checkout.sessions.retrieve(id, { stripeAccount: accountId });
      if (
        existing.status === 'open' &&
        existing.url &&
        existing.amount_total === expectedCents &&
        String(existing.success_url || '').includes('/return')
      ) {
        return { id: existing.id, url: existing.url };
      }
    } catch (err) {
      console.warn('[stripe] could not reuse pay link', id, err instanceof Error ? err.message : err);
    }
  }
  return null;
}

async function lockCheckoutCreate(docRef: DocumentReference): Promise<string[]> {
  const now = Date.now();
  return getAdminDb().runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    const data = snap.data() || {};
    const until = Number(data.stripeCheckoutLockUntil || 0);
    if (until > now) {
      throw Object.assign(
        new Error('A payment page is already opening. Wait a moment and use the same link again.'),
        { status: 409 }
      );
    }
    tx.set(docRef, { stripeCheckoutLockUntil: now + 20_000 }, { merge: true });
    return checkoutSessionIdsFromDoc(data);
  });
}

async function expireCheckoutSessions(accountId: string, sessionIds: string[], keepId?: string) {
  if (!accountId) return;
  const stripe = getStripe();
  for (const id of [...new Set(sessionIds.map((sessionId) => sessionId.trim()).filter(Boolean))]) {
    if (id === keepId) continue;
    try {
      await stripe.checkout.sessions.expire(id, {}, { stripeAccount: accountId });
    } catch (err) {
      console.warn('[stripe] could not expire pay link', id, err instanceof Error ? err.message : err);
    }
  }
}

async function refundDuplicateCharge(params: {
  tenantId: string;
  documentId: string;
  paymentIntentId?: string;
  connectedAccountId: string;
}) {
  const ref = getAdminDb().doc(`tenants/${params.tenantId}/documents/${params.documentId}`);
  if (!params.paymentIntentId || !params.connectedAccountId) {
    console.error('[stripe] duplicate payment is missing a refund target', params.documentId);
    await ref.set(
      {
        stripeDuplicateRefundError: 'Duplicate charge could not be refunded automatically.',
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );
    return;
  }
  try {
    await getStripe().refunds.create(
      { payment_intent: params.paymentIntentId, reason: 'duplicate' },
      { stripeAccount: params.connectedAccountId }
    );
    await ref.set(
      {
        stripeDuplicateRefundError: null,
        stripeDuplicatePaymentIntentId: params.paymentIntentId,
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );
    console.log('[stripe] refunded duplicate invoice payment', params.documentId);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Duplicate refund failed.';
    console.error('[stripe] duplicate refund failed', params.documentId, message);
    await ref.set(
      {
        stripeDuplicateRefundError: message,
        stripeDuplicatePaymentIntentId: params.paymentIntentId,
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );
  }
}

/** Customer submitted a bank payment that Stripe has not settled yet. */
async function markDocumentPaymentPending(tenantId: string, documentId: string) {
  const ref = getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`);
  const snap = await ref.get();
  if (!snap.exists) return;
  const data = snap.data() || {};
  if (data.paymentStatus === 'paid' || data.paymentStatus === 'pending') return;
  await ref.set(
    {
      paymentStatus: 'pending',
      updatedAt: new Date().toISOString()
    },
    { merge: true }
  );
}

async function clearStalePaymentPending(tenantId: string, documentId: string) {
  const ref = getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`);
  const snap = await ref.get();
  if (!snap.exists) return;
  const data = snap.data() || {};
  if (data.paymentStatus !== 'pending') return;
  await ref.set(
    {
      paymentStatus: 'unpaid',
      updatedAt: new Date().toISOString()
    },
    { merge: true }
  );
}

function checkoutPaymentIsProcessing(session: Stripe.Checkout.Session | null): boolean {
  if (!session) return false;
  const intent = session.payment_intent;
  const intentStatus = intent && typeof intent === 'object' ? intent.status : null;
  if (intentStatus === 'processing' || intentStatus === 'requires_action') return true;
  return session.status === 'complete' && session.payment_status === 'unpaid';
}

async function markDocumentPaid(params: {
  tenantId: string;
  documentId: string;
  sessionId?: string;
  paymentIntentId?: string;
  amountTotal?: number | null;
  /** Invoice cash only. The card fee is stored separately so it is not an overpayment. */
  invoiceAmountCents?: number | null;
  cardFeeCents?: number | null;
}): Promise<'recorded' | 'duplicate' | 'ignore' | 'missing'> {
  const ref = getAdminDb().doc(`tenants/${params.tenantId}/documents/${params.documentId}`);
  const written = await getAdminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const data = snap.data() || {};
    const applied: string[] = Array.isArray(data.stripeAppliedSessionIds)
      ? data.stripeAppliedSessionIds.map(String)
      : [];
    const connectedAccountId = String(data.stripeConnectedAccountId || '');
    const sessionIds = checkoutSessionIdsFromDoc(data);
    if (params.sessionId && applied.includes(params.sessionId)) {
      return {
        action: 'ignore' as const,
        retryRefund: Boolean(data.stripeDuplicateRefundError),
        paymentIntentId: String(data.stripeDuplicatePaymentIntentId || params.paymentIntentId || ''),
        connectedAccountId
      };
    }

    const grandCents = Math.round(Number(data.grandTotal) * 100);
    const covered = coveredInvoiceCents({
      grandTotalCents: Number.isFinite(grandCents) ? grandCents : 0,
      stripePaidAmountCents:
        typeof data.stripePaidAmountCents === 'number' ? data.stripePaidAmountCents : null,
      paymentStatus: typeof data.paymentStatus === 'string' ? data.paymentStatus : null
    });
    const decision = decideStripeInvoicePayment({
      grandTotalCents: Number.isFinite(grandCents) ? grandCents : 0,
      coveredCents: covered,
      sessionAlreadyApplied: false
    });
    const now = new Date().toISOString();
    if (decision === 'duplicate') {
      tx.set(
        ref,
        {
          ...(params.sessionId
            ? { stripeAppliedSessionIds: [...applied, params.sessionId].slice(-20) }
            : {}),
          stripeDuplicatePaymentIntentId: params.paymentIntentId || null,
          updatedAt: now
        },
        { merge: true }
      );
      return {
        action: 'duplicate' as const,
        paymentIntentId: params.paymentIntentId,
        connectedAccountId,
        sessionIds
      };
    }

    const prevPaid =
      typeof data.stripePaidAmountCents === 'number' && Number.isFinite(data.stripePaidAmountCents)
        ? data.stripePaidAmountCents
        : 0;
    const prevFee =
      typeof data.stripeCardFeeCents === 'number' && Number.isFinite(data.stripeCardFeeCents)
        ? data.stripeCardFeeCents
        : 0;
    const paidCents =
      typeof params.invoiceAmountCents === 'number'
        ? prevPaid + params.invoiceAmountCents
        : typeof params.amountTotal === 'number'
          ? params.amountTotal
          : null;
    const feeCents =
      typeof params.cardFeeCents === 'number' ? prevFee + params.cardFeeCents : prevFee;
    const patch: Record<string, unknown> = {
      paymentStatus: 'paid',
      paidAt: data.paidAt || now,
      paymentMethod: 'stripe',
      stripePaymentIntentId: params.paymentIntentId || data.stripePaymentIntentId || null,
      stripePaidAmountCents: paidCents,
      stripeCardFeeCents: feeCents > 0 ? feeCents : null,
      updatedAt: now
    };
    if (params.sessionId) {
      patch.stripeAppliedSessionIds = [...applied, params.sessionId].slice(-20);
      if (!data.stripeCheckoutSessionId || data.stripeCheckoutSessionId === params.sessionId) {
        patch.stripeCheckoutSessionId = params.sessionId;
      }
    }
    tx.set(ref, patch, { merge: true });
    return { action: 'recorded' as const, data, sessionIds, connectedAccountId };
  });
  if (!written) {
    const exists = (await ref.get()).exists;
    if (!exists) console.warn('[stripe] document not found for payment', params);
    return 'missing';
  }
  if (written.action === 'ignore') {
    if (written.retryRefund) {
      await refundDuplicateCharge({
        tenantId: params.tenantId,
        documentId: params.documentId,
        paymentIntentId: written.paymentIntentId,
        connectedAccountId: written.connectedAccountId
      });
    }
    return 'ignore';
  }
  if (written.action === 'duplicate') {
    await refundDuplicateCharge({
      tenantId: params.tenantId,
      documentId: params.documentId,
      paymentIntentId: written.paymentIntentId,
      connectedAccountId: written.connectedAccountId
    });
    await expireCheckoutSessions(written.connectedAccountId, written.sessionIds);
    return 'duplicate';
  }

  const data = written.data;
  await expireCheckoutSessions(written.connectedAccountId, written.sessionIds, params.sessionId);

  try {
    const docNumber = String(data?.documentNumber || 'Invoice');
    const customerName = String(data?.billToName || data?.customerName || 'Customer');
    const amount =
      typeof params.amountTotal === 'number'
        ? params.amountTotal / 100
        : typeof params.invoiceAmountCents === 'number'
          ? params.invoiceAmountCents / 100
          : Number(data?.grandTotal || 0);
    const { sendTenantPush } = await import('./pushNotifications');
    await sendTenantPush({
      tenantId: params.tenantId,
      type: 'invoice_paid',
      title: `Payment received · ${docNumber}`,
      body: `${customerName} · $${amount.toFixed(2)}`,
      url: '/?tab=customers'
    });
  } catch (err) {
    console.warn('[stripe] push notification failed', params.documentId, err);
  }

  // Best-effort: close the matching QBO invoice if it was pushed earlier.
  try {
    const { syncPaidInvoicePaymentToQbo } = await import('./quickbooks');
    const result = await syncPaidInvoicePaymentToQbo(params.tenantId, params.documentId, {
      uid: 'stripe'
    });
    if (result.synced && !result.skipped) {
      console.log('[stripe] QBO payment synced', params.documentId, result.qboPaymentId);
    } else if (result.reason && result.reason !== 'not_connected' && result.reason !== 'invoice_not_pushed') {
      console.log('[stripe] QBO payment sync skipped', params.documentId, result.reason);
    }
  } catch (err) {
    console.warn('[stripe] QBO payment sync failed', params.documentId, err);
  }
  return 'recorded';
}

/** A second bank debit can still be processing after the invoice is already paid. Send it back. */
async function refundIfAlreadyCovered(params: {
  tenantId: string;
  documentId: string;
  sessionId?: string;
  paymentIntentId?: string;
  connectedAccountId?: string;
}): Promise<boolean> {
  const ref = getAdminDb().doc(`tenants/${params.tenantId}/documents/${params.documentId}`);
  const claimed = await getAdminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const data = snap.data() || {};
    const applied: string[] = Array.isArray(data.stripeAppliedSessionIds)
      ? data.stripeAppliedSessionIds.map(String)
      : [];
    const connectedAccountId = String(data.stripeConnectedAccountId || params.connectedAccountId || '');
    if (params.sessionId && applied.includes(params.sessionId)) {
      if (!data.stripeDuplicateRefundError) return null;
      return {
        paymentIntentId: String(data.stripeDuplicatePaymentIntentId || params.paymentIntentId || ''),
        connectedAccountId,
        sessionIds: checkoutSessionIdsFromDoc(data)
      };
    }
    const grandCents = Math.round(Number(data.grandTotal) * 100);
    const covered = coveredInvoiceCents({
      grandTotalCents: Number.isFinite(grandCents) ? grandCents : 0,
      stripePaidAmountCents:
        typeof data.stripePaidAmountCents === 'number' ? data.stripePaidAmountCents : null,
      paymentStatus: typeof data.paymentStatus === 'string' ? data.paymentStatus : null
    });
    if (
      decideStripeInvoicePayment({
        grandTotalCents: Number.isFinite(grandCents) ? grandCents : 0,
        coveredCents: covered,
        sessionAlreadyApplied: false
      }) !== 'duplicate'
    ) {
      return null;
    }
    tx.set(
      ref,
      {
        ...(params.sessionId
          ? { stripeAppliedSessionIds: [...applied, params.sessionId].slice(-20) }
          : {}),
        stripeDuplicatePaymentIntentId: params.paymentIntentId || null,
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );
    return {
      paymentIntentId: params.paymentIntentId,
      connectedAccountId,
      sessionIds: checkoutSessionIdsFromDoc(data)
    };
  });
  if (!claimed) return false;
  await refundDuplicateCharge({
    tenantId: params.tenantId,
    documentId: params.documentId,
    paymentIntentId: claimed.paymentIntentId,
    connectedAccountId: claimed.connectedAccountId
  });
  await expireCheckoutSessions(claimed.connectedAccountId, claimed.sessionIds);
  return true;
}

function mapOutboundPaymentStatus(
  status: string
): 'payment_pending' | 'paid' | 'unpaid' | null {
  const s = status.toLowerCase();
  if (s === 'posted') return 'paid';
  if (s === 'failed' || s === 'canceled' || s === 'cancelled' || s === 'returned') {
    return 'unpaid';
  }
  if (
    s === 'processing' ||
    s === 'awaiting_funds' ||
    s === 'pending' ||
    s === 'approved' ||
    s === 'expected'
  ) {
    return 'payment_pending';
  }
  return null;
}

async function applyOutboundPaymentToBill(params: {
  tenantId: string;
  billId: string;
  paymentId: string;
  stripeStatus: string;
  failureMessage?: string | null;
}) {
  const mapped = mapOutboundPaymentStatus(params.stripeStatus);
  if (!mapped) return;

  const now = new Date().toISOString();
  const patch: Record<string, unknown> = {
    stripeOutboundPaymentId: params.paymentId,
    stripeOutboundPaymentStatus: params.stripeStatus,
    updatedAt: now
  };

  if (mapped === 'paid') {
    patch.status = 'paid';
    patch.paidAt = now;
    patch.paymentMethod = 'ach';
    patch.paymentReference = params.paymentId;
    patch.stripePaymentError = null;
  } else if (mapped === 'unpaid') {
    patch.status = 'unpaid';
    patch.paidAt = null;
    patch.stripePaymentError =
      params.failureMessage || `ACH payment ${params.stripeStatus}`;
  } else {
    patch.status = 'payment_pending';
    patch.paymentMethod = 'ach';
    patch.paymentReference = params.paymentId;
    patch.stripePaymentError = null;
  }

  await getAdminDb()
    .doc(`tenants/${params.tenantId}/vendorBills/${params.billId}`)
    .set(patch, { merge: true });

  if (mapped === 'paid') {
    try {
      const { syncPaidVendorBillPaymentToQbo } = await import('./quickbooks');
      const result = await syncPaidVendorBillPaymentToQbo(params.tenantId, params.billId, {
        uid: 'stripe'
      });
      if (result.synced && !result.skipped) {
        console.log('[stripe] QBO bill payment synced', params.billId, result.qboBillPaymentId);
      } else if (
        result.reason &&
        result.reason !== 'not_connected' &&
        result.reason !== 'bill_not_pushed'
      ) {
        console.log('[stripe] QBO bill payment sync skipped', params.billId, result.reason);
      }
    } catch (err) {
      console.warn('[stripe] QBO bill payment sync failed', params.billId, err);
    }
  }
}

async function findBillsByOutboundPayment(tenantId: string, paymentId: string) {
  const snap = await getAdminDb()
    .collection(`tenants/${tenantId}/vendorBills`)
    .where('stripeOutboundPaymentId', '==', paymentId)
    .limit(50)
    .get();
  return snap.docs;
}

function sessionMatchesDocument(
  session: Stripe.Checkout.Session,
  tenantId: string,
  documentId: string
): boolean {
  const metaTenant = String(session.metadata?.tenantId || '');
  const metaDoc = String(session.metadata?.documentId || '');
  if (metaDoc && metaDoc !== documentId) return false;
  if (metaTenant && metaTenant !== tenantId) return false;
  // Prefer explicit metadata match; allow sessions with no metadata only when id was preferred.
  return !metaDoc || metaDoc === documentId;
}

async function retrieveCheckoutSession(
  stripe: Stripe,
  sessionId: string,
  connectedAccountId?: string | null
): Promise<Stripe.Checkout.Session | null> {
  const params = { expand: ['payment_intent'] as ['payment_intent'] };
  // Destination charges live on the platform account.
  try {
    return await stripe.checkout.sessions.retrieve(sessionId, params);
  } catch {
    // ignore — may be a direct-charge session on the connected account
  }
  if (connectedAccountId) {
    try {
      return await stripe.checkout.sessions.retrieve(sessionId, params, {
        stripeAccount: connectedAccountId
      });
    } catch {
      // ignore
    }
  }
  return null;
}

async function findPaidCheckoutForDocument(params: {
  stripe: Stripe;
  tenantId: string;
  documentId: string;
  preferredSessionId?: string;
  connectedAccountId?: string | null;
}): Promise<Stripe.Checkout.Session | null> {
  const { stripe, tenantId, documentId, preferredSessionId, connectedAccountId } = params;

  if (preferredSessionId) {
    const preferred = await retrieveCheckoutSession(
      stripe,
      preferredSessionId,
      connectedAccountId
    );
    if (preferred?.payment_status === 'paid' && sessionMatchesDocument(preferred, tenantId, documentId)) {
      return preferred;
    }
  }

  const pools: Array<{ accountId?: string }> = [{}, ...(connectedAccountId ? [{ accountId: connectedAccountId }] : [])];
  for (const pool of pools) {
    try {
      const listed = await stripe.checkout.sessions.list(
        { limit: 100 },
        pool.accountId ? { stripeAccount: pool.accountId } : undefined
      );
      const paid = listed.data.find(
        (s) =>
          s.payment_status === 'paid' &&
          String(s.metadata?.documentId || '') === documentId &&
          String(s.metadata?.tenantId || '') === tenantId
      );
      if (paid) return paid;
    } catch (err) {
      console.warn('[stripe] checkout session list failed', pool.accountId || 'platform', err);
    }
  }

  // Last resort: payment intents with our metadata on the connected account (direct charges).
  if (connectedAccountId) {
    try {
      const intents = await stripe.paymentIntents.list(
        { limit: 100 },
        { stripeAccount: connectedAccountId }
      );
      const paidIntent = intents.data.find(
        (pi) =>
          pi.status === 'succeeded' &&
          String(pi.metadata?.documentId || '') === documentId &&
          String(pi.metadata?.tenantId || '') === tenantId
      );
      if (paidIntent) {
        // Synthesize a minimal session-like object for markDocumentPaid callers.
        return {
          id: preferredSessionId || `pi-fallback-${paidIntent.id}`,
          object: 'checkout.session',
          payment_status: 'paid',
          payment_intent: paidIntent.id,
          amount_total: paidIntent.amount_received || paidIntent.amount,
          metadata: {
            tenantId,
            documentId,
            ...(paidIntent.metadata?.invoiceAmountCents
              ? { invoiceAmountCents: String(paidIntent.metadata.invoiceAmountCents) }
              : {}),
            ...(paidIntent.metadata?.cardFeeCents
              ? { cardFeeCents: String(paidIntent.metadata.cardFeeCents) }
              : {})
          }
        } as unknown as Stripe.Checkout.Session;
      }
    } catch (err) {
      console.warn('[stripe] payment intent list failed', err);
    }
  }

  return null;
}

/**
 * Webhook must be registered BEFORE express.json() so the raw body is preserved
 * for signature verification.
 */
export function registerStripeWebhookRoute(app: Express) {
  app.post(
    '/api/stripe/webhook',
    express.raw({ type: 'application/json' }),
    async (req, res) => {
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
      if (!webhookSecret) {
        console.error('[stripe] STRIPE_WEBHOOK_SECRET is not set');
        res.status(503).send('Webhook secret not configured');
        return;
      }
      if (!isFirebaseAdminConfigured()) {
        res.status(503).send('Firebase Admin not configured');
        return;
      }

      const signature = req.headers['stripe-signature'];
      if (!signature || typeof signature !== 'string') {
        res.status(400).send('Missing stripe-signature');
        return;
      }

      let event: Stripe.Event;
      try {
        const stripe = getStripe();
        event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
      } catch (err: any) {
        console.error('[stripe] webhook signature failed', err?.message);
        res.status(400).send(`Webhook Error: ${err?.message || 'invalid signature'}`);
        return;
      }

      try {
        if (event.type === 'checkout.session.completed') {
          const session = event.data.object as Stripe.Checkout.Session;
          const tenantId = String(session.metadata?.tenantId || '');
          const documentId = String(session.metadata?.documentId || '');
          // Cards are paid immediately. ACH may still be processing here.
          if (tenantId && documentId && session.payment_status === 'paid') {
            const pi =
              typeof session.payment_intent === 'string'
                ? session.payment_intent
                : session.payment_intent?.id;
            await markDocumentPaid({
              tenantId,
              documentId,
              sessionId: session.id,
              paymentIntentId: pi || undefined,
              amountTotal: session.amount_total,
              ...checkoutAmountMeta(session)
            });
          } else if (tenantId && documentId && session.payment_status === 'unpaid') {
            const pi =
              typeof session.payment_intent === 'string'
                ? session.payment_intent
                : session.payment_intent?.id;
            const refunded = await refundIfAlreadyCovered({
              tenantId,
              documentId,
              sessionId: session.id,
              paymentIntentId: pi || undefined,
              connectedAccountId: event.account
            });
            if (!refunded) await markDocumentPaymentPending(tenantId, documentId);
          }
        }

        if (event.type === 'checkout.session.async_payment_succeeded') {
          const session = event.data.object as Stripe.Checkout.Session;
          const tenantId = String(session.metadata?.tenantId || '');
          const documentId = String(session.metadata?.documentId || '');
          if (tenantId && documentId) {
            const pi =
              typeof session.payment_intent === 'string'
                ? session.payment_intent
                : session.payment_intent?.id;
            await markDocumentPaid({
              tenantId,
              documentId,
              sessionId: session.id,
              paymentIntentId: pi || undefined,
              amountTotal: session.amount_total,
              ...checkoutAmountMeta(session)
            });
          }
        }

        if (event.type === 'checkout.session.async_payment_failed') {
          const session = event.data.object as Stripe.Checkout.Session;
          const tenantId = String(session.metadata?.tenantId || '');
          const documentId = String(session.metadata?.documentId || '');
          if (tenantId && documentId) {
            const ref = getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`);
            await ref.set(
              {
                paymentStatus: 'failed',
                updatedAt: new Date().toISOString()
              },
              { merge: true }
            );
          }
        }

        if (event.type === 'account.updated') {
          const account = event.data.object as Stripe.Account;
          const tenantId = String(account.metadata?.tenantId || '');
          if (tenantId && account.id) {
            await refreshAccountStatus(tenantId, account.id);
          }
        }

        if (
          event.type === 'treasury.outbound_payment.posted' ||
          event.type === 'treasury.outbound_payment.failed' ||
          event.type === 'treasury.outbound_payment.canceled' ||
          event.type === 'treasury.outbound_payment.returned'
        ) {
          const payment = event.data.object as Stripe.Treasury.OutboundPayment;
          const tenantId = String(payment.metadata?.tenantId || '');
          const billIds = String(payment.metadata?.billIds || '')
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean);
          const returnedReason = payment.returned_details?.code
            ? String(payment.returned_details.code)
            : '';
          const failMsg =
            payment.status === 'failed'
              ? 'ACH payment failed'
              : payment.status === 'returned'
                ? returnedReason || 'ACH payment returned'
                : payment.status === 'canceled'
                  ? 'ACH payment canceled'
                  : null;
          const targets =
            billIds.length > 0
              ? billIds.map((id) => ({ id }))
              : tenantId
                ? await findBillsByOutboundPayment(tenantId, payment.id)
                : [];
          if (tenantId) {
            for (const doc of targets) {
              await applyOutboundPaymentToBill({
                tenantId,
                billId: doc.id,
                paymentId: payment.id,
                stripeStatus: String(payment.status || ''),
                failureMessage: failMsg
              });
            }
          }
        }

        res.json({ received: true });
      } catch (err: any) {
        console.error('[stripe] webhook handler failed', err);
        res.status(500).json({ error: err?.message || 'Webhook handler failed' });
      }
    }
  );
}

function escapeHtml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function locatePayToken(rawToken: string): Promise<{
  tenantId: string;
  documentId: string;
  method: 'ach' | 'card' | 'both';
} | null> {
  const token = String(rawToken || '').trim();
  if (!/^[a-f0-9]{32,}$/i.test(token)) return null;
  if (!isFirebaseAdminConfigured()) return null;
  const tokenSnap = await getAdminDb().doc(`invoicePayTokens/${token}`).get();
  if (!tokenSnap.exists) return null;
  const record = tokenSnap.data() || {};
  const tenantId = String(record.tenantId || '').trim();
  const documentId = String(record.documentId || '').trim();
  if (!tenantId || !documentId) return null;
  const method = record.method === 'card' ? 'card' : record.method === 'both' ? 'both' : 'ach';
  return { tenantId, documentId, method };
}

function payLinkLanding(
  res: Response,
  input: {
    token: string;
    nursery: string;
    number: string;
    balance: number | null;
    alreadyPaid: boolean;
  }
): void {
  const token = escapeHtml(input.token);
  const nursery = escapeHtml(input.nursery);
  const number = input.number ? escapeHtml(input.number) : '';
  const amount =
    input.balance == null
      ? ''
      : escapeHtml(
          input.balance.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
        );
  const heading = input.alreadyPaid ? 'This invoice is already paid.' : 'Opening your invoice…';
  const detail = input.alreadyPaid
    ? 'Nothing is due on this invoice.'
    : 'Taking you to the secure payment page.';
  const button = input.alreadyPaid
    ? ''
    : `<form method="post" action="/pay/${token}/checkout" style="margin-top:1.25rem;">
        <button type="submit" style="background:#0e7490;color:#fff;border:0;border-radius:12px;padding:0.75rem 1rem;font-weight:700;cursor:pointer;">Pay invoice</button>
      </form>`;
  const script = `<script>
    fetch('/pay/${token}/view', { method: 'POST', keepalive: true }).catch(function () {});
    ${input.alreadyPaid ? '' : `window.setTimeout(function () { window.location.replace('/pay/${token}/checkout'); }, 400);`}
  </script>`;
  res
    .status(200)
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${number ? `Invoice ${number}` : 'Invoice'}</title>
</head>
<body style="margin:0;background:#f8fafc;color:#0f172a;font-family:Arial,sans-serif;">
  <main style="max-width:28rem;margin:4rem auto;padding:1.5rem;background:#fff;border:1px solid #e2e8f0;border-radius:16px;">
    <p style="margin:0;font-size:0.75rem;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;">${nursery}</p>
    <h1 style="margin:0.5rem 0 0;font-size:1.25rem;">${escapeHtml(heading)}</h1>
    ${number ? `<p style="margin:0.75rem 0 0;font-size:1rem;">Invoice ${number}${amount ? ` · ${amount}` : ''}</p>` : ''}
    <p style="margin:0.75rem 0 0;font-size:0.95rem;line-height:1.5;color:#334155;">${escapeHtml(detail)}</p>
    ${button}
  </main>
  ${script}
</body>
</html>`);
}

/** A customer opened the pay link. Sending the invoice does not count. */
async function markInvoiceViewed(tenantId: string, documentId: string) {
  const ref = getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`);
  const snap = await ref.get();
  if (!snap.exists) return;
  const data = snap.data() || {};
  if (data.type && data.type !== 'invoice') return;
  const now = new Date().toISOString();
  const patch: { viewedAt?: string; lastViewedAt: string } = { lastViewedAt: now };
  if (!String(data.viewedAt || '').trim()) patch.viewedAt = now;
  await ref.set(patch, { merge: true });
}

function payReturnPage(
  res: Response,
  input: {
    nursery: string;
    number: string;
    amount?: string;
    outcome: 'received' | 'duplicate' | 'submitted' | 'canceled' | 'unknown';
    retryUrl?: string;
  }
): void {
  const nursery = escapeHtml(input.nursery || 'Nursery');
  const number = input.number ? escapeHtml(input.number) : '';
  const amount = input.amount ? escapeHtml(input.amount) : '';
  const copy =
    input.outcome === 'received'
      ? {
          title: 'Payment received',
          detail: 'Thank you. This invoice is paid. You can close this page.'
        }
      : input.outcome === 'duplicate'
        ? {
            title: 'This invoice is already paid',
            detail:
              'You do not need to pay again. If a second charge went through, it is being returned to the same card or bank account.'
          }
      : input.outcome === 'submitted'
        ? {
            title: 'Payment submitted',
            detail:
              'Your bank payment is processing. It can take a few business days to clear. You do not need to pay again. You can close this page.'
          }
        : input.outcome === 'canceled'
          ? {
              title: 'Payment not completed',
              detail: 'No payment was made. You can return to the invoice and pay when you are ready.'
            }
          : {
              title: 'Payment submitted',
              detail:
                'If you finished paying, you can close this page. The nursery will email you if anything else is needed.'
            };
  const retry =
    input.outcome === 'canceled' && input.retryUrl
      ? `<p style="margin:1.25rem 0 0;"><a href="${escapeHtml(input.retryUrl)}" style="display:inline-block;background:#0e7490;color:#fff;text-decoration:none;border-radius:12px;padding:0.75rem 1rem;font-weight:700;">Return to invoice</a></p>`
      : '';
  res
    .status(200)
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(copy.title)}</title>
</head>
<body style="margin:0;background:#f8fafc;color:#0f172a;font-family:Arial,sans-serif;">
  <main style="max-width:28rem;margin:4rem auto;padding:1.5rem;background:#fff;border:1px solid #e2e8f0;border-radius:16px;">
    <p style="margin:0;font-size:0.75rem;letter-spacing:0.08em;text-transform:uppercase;color:#64748b;">${nursery}</p>
    <h1 style="margin:0.5rem 0 0;font-size:1.25rem;">${escapeHtml(copy.title)}</h1>
    ${number ? `<p style="margin:0.75rem 0 0;font-size:1rem;">Invoice ${number}${amount ? ` · ${amount}` : ''}</p>` : ''}
    <p style="margin:0.75rem 0 0;font-size:0.95rem;line-height:1.5;color:#334155;">${escapeHtml(copy.detail)}</p>
    ${retry}
  </main>
</body>
</html>`);
}

function payLinkPage(res: Response, status: number, message: string): void {
  const safe = escapeHtml(message || 'This pay link could not be opened.');
  res
    .status(status)
    .type('html')
    .send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Invoice payment</title>
</head>
<body style="margin:0;background:#f8fafc;color:#0f172a;font-family:Arial,sans-serif;">
  <main style="max-width:28rem;margin:4rem auto;padding:1.5rem;background:#fff;border:1px solid #e2e8f0;border-radius:16px;">
    <p style="margin:0;font-size:1rem;line-height:1.5;">${safe}</p>
  </main>
</body>
</html>`);
}

/** Lasting customer link. Stripe Checkout itself expires in 24 hours; this address starts a new one. */
function customerPayUrl(token: string): string {
  return `${appOrigin()}/pay/${encodeURIComponent(token)}`;
}

async function ensureCustomerPayToken(
  tenantId: string,
  documentId: string,
  doc: Record<string, any>,
  payMethod: 'ach' | 'card' | 'both'
): Promise<string> {
  const field = payMethod === 'card' ? 'stripeCardPayToken' : 'stripePayToken';
  let token = String(doc[field] || '').trim();
  const now = new Date().toISOString();
  if (!token) {
    token = crypto.randomBytes(24).toString('hex');
    doc[field] = token;
    await getAdminDb()
      .doc(`tenants/${tenantId}/documents/${documentId}`)
      .set({ [field]: token, updatedAt: now }, { merge: true });
  }
  await getAdminDb()
    .doc(`invoicePayTokens/${token}`)
    .set(
      {
        tenantId,
        documentId,
        method: payMethod,
        createdAt: now,
        updatedAt: now
      },
      { merge: true }
    );
  return token;
}

/**
 * Create (or reuse) a Stripe Checkout session for an invoice.
 * `durableUrl` is the NurseryOS address that stays valid after the Stripe page expires.
 */
async function openInvoiceCheckout(params: {
  tenantId: string;
  documentId: string;
  method?: unknown;
  reuseOpen?: boolean;
}): Promise<{ url: string; sessionId: string; durableUrl: string }> {
  const tenantId = params.tenantId;
  const documentId = params.documentId;
  const integration = await loadIntegration(tenantId);
  if (!integration?.accountId) {
    throw Object.assign(new Error('Connect Stripe for this nursery in Team settings first.'), {
      status: 400
    });
  }
  if (!integration.chargesEnabled) {
    throw Object.assign(
      new Error('Stripe onboarding is incomplete. Finish Connect setup in Team, then try again.'),
      { status: 400 }
    );
  }

  const docRef = getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`);
  const snap = await docRef.get();
  if (!snap.exists) {
    throw Object.assign(new Error('Invoice/estimate document not found.'), { status: 404 });
  }
  const doc = snap.data() || {};
  if (doc.type !== 'invoice') {
    throw Object.assign(new Error('Only invoices can be collected via Stripe.'), { status: 400 });
  }

  const grandTotal = Number(doc.grandTotal);
  if (!Number.isFinite(grandTotal) || grandTotal <= 0) {
    throw Object.assign(new Error('Invoice total must be greater than $0.'), { status: 400 });
  }
  const grandCents = Math.round(grandTotal * 100);
  const alreadyPaidCents =
    typeof doc.stripePaidAmountCents === 'number' && Number.isFinite(doc.stripePaidAmountCents)
      ? Math.max(0, Math.round(doc.stripePaidAmountCents))
      : doc.paymentStatus === 'paid'
        ? grandCents
        : 0;
  const amountCents = Math.max(0, grandCents - Math.min(alreadyPaidCents, grandCents));
  if (amountCents < 50) {
    throw Object.assign(
      new Error(
        amountCents === 0
          ? 'This invoice is already paid.'
          : 'Stripe requires a minimum charge of $0.50.'
      ),
      { status: 400 }
    );
  }

  const tenantSnap = await getAdminDb().doc(`tenants/${tenantId}`).get();
  const tenantData = tenantSnap.data() || {};
  const cardFeePilot = cardFeePilotTenant({
    id: tenantId,
    name: tenantData.name,
    publicAvailabilitySlug: tenantData.publicAvailabilitySlug
  });
  const requested = String(params.method || '');
  const payMethod: 'ach' | 'card' | 'both' = !cardFeePilot
    ? 'both'
    : requested === 'card'
      ? 'card'
      : 'ach';
  let feeCents = 0;
  let feePercent = 0;
  if (payMethod === 'card') {
    const savedPercent = normalizeCardFeePercent(Number(tenantData.cardFeePercent));
    feePercent = savedPercent ?? 0;
    feeCents = cardFeeCents(amountCents, feePercent);
    if (!doc.cardFeeEnabled) {
      throw Object.assign(new Error('Turn on the credit card fee at the bottom of this invoice.'), {
        status: 400
      });
    }
    if (feeCents < 1) {
      throw Object.assign(
        new Error('Set the card fee percent in Settings before creating a card link.'),
        { status: 400 }
      );
    }
  }

  const payToken = await ensureCustomerPayToken(tenantId, documentId, doc, payMethod);
  const durableUrl = customerPayUrl(payToken);
  const returnPath = `/pay/${encodeURIComponent(payToken)}/return`;
  const stripe = getStripe();
  const expectedCents = amountCents + (payMethod === 'card' ? feeCents : 0);
  const preferredSessionId =
    payMethod === 'card'
      ? String(doc.stripeCardCheckoutSessionId || '')
      : String(doc.stripeCheckoutSessionId || '');
  const knownSessionIds = [
    preferredSessionId,
    ...checkoutSessionIdsFromDoc(doc)
  ];
  const openSession = await findOpenCheckout(integration.accountId, knownSessionIds, expectedCents);
  if (openSession) {
    await expireCheckoutSessions(integration.accountId, knownSessionIds, openSession.id);
    return { url: openSession.url, sessionId: openSession.id, durableUrl };
  }

  const docNumber = String(doc.documentNumber || documentId);
  const customerName = String(doc.billToName || doc.customerName || 'Customer');
  const customerEmail = String(doc.customerEmail || '').trim();

  try {
    await stripe.accounts.update(integration.accountId, {
      capabilities: {
        us_bank_account_ach_payments: { requested: true }
      }
    });
  } catch (err) {
    console.warn('[stripe] could not request ACH capability', integration.accountId, err);
  }

  const feeLabel =
    feePercent % 1 === 0 ? String(feePercent) : feePercent.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [
    {
      quantity: 1,
      price_data: {
        currency: 'usd',
        unit_amount: amountCents,
        product_data: {
          name: `Invoice ${docNumber}`,
          description: `Payment for ${customerName}`.slice(0, 500)
        }
      }
    }
  ];
  if (payMethod === 'card') {
    lineItems.push({
      quantity: 1,
      price_data: {
        currency: 'usd',
        unit_amount: feeCents,
        product_data: {
          name: `Card fee (${feeLabel}%)`,
          description: `Card fee for invoice ${docNumber}`.slice(0, 500)
        }
      }
    });
  }

  const payMeta = {
    tenantId,
    documentId,
    documentNumber: docNumber,
    payMethod,
    invoiceAmountCents: String(amountCents),
    cardFeeCents: String(payMethod === 'card' ? feeCents : 0)
  };

  const freshSessionIds = await lockCheckoutCreate(docRef);
  const openAfterLock = await findOpenCheckout(
    integration.accountId,
    freshSessionIds,
    expectedCents
  );
  if (openAfterLock) {
    await docRef.set({ stripeCheckoutLockUntil: 0, updatedAt: new Date().toISOString() }, { merge: true });
    await expireCheckoutSessions(integration.accountId, freshSessionIds, openAfterLock.id);
    return { url: openAfterLock.url, sessionId: openAfterLock.id, durableUrl };
  }

  let session: Stripe.Checkout.Session;
  try {
  session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      // Explicit types so ACH appears for Connect direct charges (dynamic PM alone can hide it).
      payment_method_types:
        payMethod === 'card'
          ? ['card']
          : payMethod === 'ach'
            ? ['us_bank_account']
            : ['card', 'us_bank_account'],
      ...(payMethod !== 'card'
        ? {
            payment_method_options: {
              us_bank_account: {
                financial_connections: {
                  permissions: ['payment_method'] as (
                    | 'payment_method'
                    | 'balances'
                    | 'ownership'
                    | 'transactions'
                  )[]
                },
                verification_method: 'automatic' as const
              }
            }
          }
        : {}),
      line_items: lineItems,
      success_url: `${appOrigin()}${returnPath}?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appOrigin()}${returnPath}?canceled=1`,
      customer_email: customerEmail || undefined,
      metadata: payMeta,
      payment_intent_data: {
        metadata: payMeta
      }
    },
    { stripeAccount: integration.accountId }
  );
  } catch (err) {
    await docRef.set({ stripeCheckoutLockUntil: 0 }, { merge: true });
    throw err;
  }

  const now = new Date().toISOString();
  const issued = [...new Set([...freshSessionIds, ...knownSessionIds, session.id])].slice(-10);
  await docRef.set(
    {
      ...(payMethod === 'card'
        ? {
            stripeCardCheckoutSessionId: session.id,
            stripeCardCheckoutUrl: session.url || null
          }
        : {
            stripeCheckoutSessionId: session.id,
            stripeCheckoutUrl: session.url || null
          }),
      stripeIssuedSessionIds: issued,
      stripeConnectedAccountId: integration.accountId,
      stripeCheckoutLockUntil: 0,
      updatedAt: now
    },
    { merge: true }
  );
  await expireCheckoutSessions(integration.accountId, issued, session.id);

  if (!session.url) {
    throw Object.assign(new Error('Stripe did not return a pay link.'), { status: 502 });
  }
  return { url: session.url, sessionId: session.id, durableUrl };
}

export function registerStripeRoutes(app: Express) {
  app.get('/api/stripe/config-status', (_req, res) => {
    const secret = process.env.STRIPE_SECRET_KEY?.trim() || '';
    res.json({
      configured: isStripeConfigured() && isFirebaseAdminConfigured(),
      stripe: isStripeConfigured(),
      firebaseAdmin: isFirebaseAdminConfigured(),
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY?.trim() || null,
      testMode: secret.startsWith('sk_test_')
    });
  });

  app.get('/api/stripe/status', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.query.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertStripeDashboard(tenantId, uid);

      let integration = await loadIntegration(tenantId);
      if (integration?.accountId && isStripeConfigured()) {
        try {
          integration = await refreshAccountStatus(tenantId, integration.accountId, uid);
        } catch (err) {
          console.warn('[stripe] status refresh failed', err);
        }
      }

      let treasuryPlatformAccess: boolean | null = null;
      let platformAccountId: string | null = null;
      let platformAccountName: string | null = null;
      let platformKeyHint: string | null = null;
      if (isStripeConfigured()) {
        try {
          const stripe = getStripe();
          const platform = await retrievePlatformAccount(stripe);
          platformAccountId = platform.id;
          platformAccountName = platform.name;
          platformKeyHint = keyHint();
          if (requireStripeSecret().startsWith('sk_test_')) {
            treasuryPlatformAccess = await platformHasTreasuryAccess(stripe);
          }
        } catch (err) {
          console.warn('[stripe] platform status probe failed', err);
          treasuryPlatformAccess = null;
        }
      }

      res.json({
        connected: Boolean(integration?.accountId),
        accountId: integration?.accountId || null,
        chargesEnabled: Boolean(integration?.chargesEnabled),
        detailsSubmitted: Boolean(integration?.detailsSubmitted),
        payoutsEnabled: Boolean(integration?.payoutsEnabled),
        connectedAt: integration?.connectedAt || null,
        accountKind: integration?.accountKind || null,
        treasuryCapability: integration?.treasuryCapability || 'unrequested',
        financialAccountId: integration?.financialAccountId || null,
        financialAccountStatus: integration?.financialAccountStatus || null,
        treasuryReady:
          integration?.treasuryCapability === 'active' &&
          Boolean(integration?.financialAccountId),
        treasuryPlatformAccess,
        treasuryActivateUrl: TREASURY_ACTIVATE_URL,
        platformAccountId,
        platformAccountName,
        platformKeyHint,
        configured: isStripeConfigured() && isFirebaseAdminConfigured(),
        testMode: isStripeConfigured() && requireStripeSecret().startsWith('sk_test_')
      });
    })
  );

  /**
   * Short-lived session for Stripe’s embedded dashboard (payments, refunds,
   * disputes, payouts, balance, account, documents). Owner or admin.
   */
  app.post('/api/stripe/account-session', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertStripeDashboard(tenantId, uid);
      const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY?.trim() || '';
      if (!publishableKey) {
        throw Object.assign(
          new Error('Stripe publishable key is not configured on the server.'),
          { status: 503 }
        );
      }
      const integration = await loadIntegration(tenantId);
      if (!integration?.accountId) {
        res.status(400).json({ error: 'Stripe is not connected for this nursery.' });
        return;
      }

      const stripe = getStripe();
      const session = await createDashboardAccountSession(
        stripe,
        integration.accountId,
        integration.accountKind
      );
      if (!session.client_secret) {
        throw Object.assign(new Error('Stripe did not return a dashboard session.'), {
          status: 502
        });
      }
      const enabled = session.components as unknown as Record<
        string,
        { enabled?: boolean } | undefined
      >;
      res.json({
        clientSecret: session.client_secret,
        publishableKey,
        sections: {
          disputes: Boolean(enabled.disputes_list?.enabled),
          methods: Boolean(enabled.payment_method_settings?.enabled)
        }
      });
    })
  );

  /** Lightweight flag for Purchasing ACH — office can pay bills but not manage Connect. */
  app.get('/api/stripe/treasury-ready', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.query.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertStripeOwner(tenantId, uid);
      const integration = await loadIntegration(tenantId);
      res.json({
        treasuryReady:
          integration?.treasuryCapability === 'active' &&
          Boolean(integration?.financialAccountId),
        connected: Boolean(integration?.accountId)
      });
    })
  );

  app.post('/api/stripe/connect', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertStripeOwner(tenantId, uid);
      if (!isFirebaseAdminConfigured()) {
        throw Object.assign(new Error('Firebase Admin is not configured on the server.'), {
          status: 503
        });
      }

      const stripe = getStripe();
      let integration = await loadIntegration(tenantId);
      let accountId = integration?.accountId;
      const isTestMode = requireStripeSecret().startsWith('sk_test_');

      const tenantSnap = await getAdminDb().doc(`tenants/${tenantId}`).get();
      const tenantName = String(tenantSnap.data()?.name || 'Nursery');
      const memberSnap = await getAdminDb().doc(`tenants/${tenantId}/members/${uid}`).get();
      const email = String(memberSnap.data()?.email || '');

      // Sandbox: drop incomplete Express accounts that are stuck on hosted SSN.
      if (isTestMode && accountId && !integration?.chargesEnabled) {
        try {
          await stripe.accounts.del(accountId);
        } catch (err) {
          console.warn('[stripe] test-mode account delete failed', err);
        }
        await integrationRef(tenantId).delete();
        accountId = undefined;
        integration = null;
      }

      if (!accountId) {
        if (isTestMode) {
          const account = await createSandboxReadyAccount(stripe, {
            tenantId,
            tenantName,
            email: email || undefined,
            ip: clientIp(req),
            withTreasury: false
          });
          accountId = account.id;
          integration = await refreshAccountStatus(tenantId, accountId, uid);
          if (!integration.chargesEnabled) {
            const due = (account.requirements?.currently_due || []).join(', ');
            throw Object.assign(
              new Error(
                `Sandbox Stripe account created but charges are not enabled yet${
                  due ? ` (still due: ${due})` : ''
                }. Check Stripe Dashboard → Connect.`
              ),
              { status: 502 }
            );
          }
          res.json({
            accountId,
            onboardingUrl: null,
            chargesEnabled: true,
            detailsSubmitted: Boolean(integration.detailsSubmitted),
            treasuryReady: false,
            treasuryPlatformAccess: false,
            testMode: true
          });
          return;
        }

        // Live: Custom + Account Links. Card payments only — no Treasury.
        // Do not prefill business_profile.url with the platform origin — Stripe
        // crawls that URL for verification, and bot-blocking CDNs often 403 it.
        const account = await stripe.accounts.create({
          type: 'custom',
          country: 'US',
          email: email || undefined,
          capabilities: { ...BASE_CONNECT_CAPABILITIES },
          business_profile: {
            name: tenantName,
            product_description: `${tenantName} nursery wholesale and plant orders`
          },
          metadata: { tenantId, nurseryos: '1' }
        });
        accountId = account.id;
        integration = await refreshAccountStatus(tenantId, accountId, uid);
      }

      const link = await stripe.accountLinks.create({
        account: accountId!,
        refresh_url: `${appOrigin()}/?stripe=refresh`,
        return_url: `${appOrigin()}/?stripe=return`,
        type: 'account_onboarding'
      });

      res.json({
        accountId,
        onboardingUrl: link.url,
        chargesEnabled: Boolean(integration?.chargesEnabled),
        detailsSubmitted: Boolean(integration?.detailsSubmitted),
        testMode: isTestMode
      });
    })
  );

  app.post('/api/stripe/disconnect', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertStripeOwner(tenantId, uid);
      const existing = await loadIntegration(tenantId);
      if (existing?.accountId && isStripeConfigured()) {
        try {
          const stripe = getStripe();
          await stripe.accounts.del(existing.accountId);
        } catch (err) {
          console.warn('[stripe] disconnect account delete failed', err);
        }
      }
      await integrationRef(tenantId).delete();
      res.json({ success: true });
    })
  );

  /**
   * Request Treasury + create FinancialAccount on an existing connected account.
   * Express accounts cannot use Treasury — reconnect creates a platform-managed account.
   */
  app.post('/api/stripe/enable-treasury', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertStripeOwner(tenantId, uid);
      if (!isFirebaseAdminConfigured()) {
        throw Object.assign(new Error('Firebase Admin is not configured on the server.'), {
          status: 503
        });
      }

      const integration = await loadIntegration(tenantId);
      if (!integration?.accountId) {
        throw Object.assign(new Error('Connect Stripe for this nursery first.'), { status: 400 });
      }

      const stripe = getStripe();
      const account = await stripe.accounts.retrieve(integration.accountId);
      const kind = accountKindFromStripe(account);
      if (kind === 'express') {
        throw Object.assign(
          new Error(
            'This nursery uses an Express Stripe account, which cannot use Treasury (vendor ACH). Disconnect Stripe in Team, then Connect again to create a platform-managed account with Treasury.'
          ),
          { status: 400 }
        );
      }

      try {
        await stripe.accounts.update(integration.accountId, {
          capabilities: {
            treasury: { requested: true },
            us_bank_account_ach_payments: { requested: true }
          }
        });
      } catch (err: any) {
        if (isUnknownTreasuryCapabilityError(err)) {
          const platform = await retrievePlatformAccount(stripe).catch(() => undefined);
          throw treasuryNotActivatedError(platform);
        }
        throw Object.assign(
          new Error(err?.message || 'Could not request Treasury on this Stripe account.'),
          { status: 400 }
        );
      }

      // Sandbox Custom: accept Treasury TOS via API so capability can activate without hosted form.
      if (requireStripeSecret().startsWith('sk_test_')) {
        try {
          await stripe.accounts.update(integration.accountId, {
            settings: {
              treasury: {
                tos_acceptance: {
                  date: Math.floor(Date.now() / 1000),
                  ip: clientIp(req)
                }
              }
            }
          });
        } catch (err) {
          console.warn('[stripe] sandbox treasury TOS accept failed', err);
        }
      }

      const refreshed = await refreshAccountStatus(tenantId, integration.accountId, uid);
      let onboardingUrl: string | null = null;
      if (refreshed.treasuryCapability !== 'active') {
        const link = await stripe.accountLinks.create({
          account: integration.accountId,
          refresh_url: `${appOrigin()}/?stripe=refresh`,
          return_url: `${appOrigin()}/?stripe=return`,
          type: 'account_onboarding'
        });
        onboardingUrl = link.url;
      }

      res.json({
        accountId: refreshed.accountId,
        treasuryCapability: refreshed.treasuryCapability,
        financialAccountId: refreshed.financialAccountId || null,
        financialAccountStatus: refreshed.financialAccountStatus || null,
        treasuryReady:
          refreshed.treasuryCapability === 'active' && Boolean(refreshed.financialAccountId),
        onboardingUrl
      });
    })
  );

  /**
   * Sandbox-only one-shot: wipe connected account, create Custom + Treasury + FA,
   * and fund $1,000 test balance so vendor ACH can be tried immediately.
   */
  app.post('/api/stripe/sandbox-onboard-treasury', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '').trim();
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertStripeOwner(tenantId, uid);
      if (!isFirebaseAdminConfigured()) {
        throw Object.assign(new Error('Firebase Admin is not configured on the server.'), {
          status: 503
        });
      }
      if (!requireStripeSecret().startsWith('sk_test_')) {
        throw Object.assign(
          new Error('Sandbox Treasury onboard only works with sk_test_ keys.'),
          { status: 400 }
        );
      }

      const stripe = getStripe();
      treasuryAccessCache = null; // force fresh probe
      const platform = await retrievePlatformAccount(stripe);
      const hasAccess = await platformHasTreasuryAccess(stripe);
      if (!hasAccess) {
        throw treasuryNotActivatedError(platform);
      }

      const existing = await loadIntegration(tenantId);
      if (existing?.accountId) {
        try {
          await stripe.accounts.del(existing.accountId);
        } catch (err) {
          console.warn('[stripe] sandbox onboard delete failed', err);
        }
        await integrationRef(tenantId).delete();
      }

      const tenantSnap = await getAdminDb().doc(`tenants/${tenantId}`).get();
      const tenantName = String(tenantSnap.data()?.name || 'Nursery');
      const memberSnap = await getAdminDb().doc(`tenants/${tenantId}/members/${uid}`).get();
      const email = String(memberSnap.data()?.email || '');

      let account: Stripe.Account;
      try {
        account = await createSandboxReadyAccount(stripe, {
          tenantId,
          tenantName,
          email: email || undefined,
          ip: clientIp(req),
          withTreasury: true
        });
      } catch (err) {
        if (isUnknownTreasuryCapabilityError(err)) {
          throw treasuryNotActivatedError(platform);
        }
        throw err;
      }

      let integration = await refreshAccountStatus(tenantId, account.id, uid);

      // Poll briefly for treasury capability to flip active
      for (let i = 0; i < 5 && integration.treasuryCapability !== 'active'; i++) {
        await new Promise((r) => setTimeout(r, 800));
        integration = await refreshAccountStatus(tenantId, account.id, uid);
      }

      if (integration.treasuryCapability !== 'active') {
        throw Object.assign(
          new Error(
            `Sandbox account created but treasury capability is still "${integration.treasuryCapability}". ` +
              `Check Stripe Dashboard → Connect → ${account.id} → Capabilities, and finish any due requirements.`
          ),
          { status: 502 }
        );
      }

      if (!integration.financialAccountId) {
        try {
          const fa = await ensureFinancialAccount(stripe, account.id, null);
          if (fa) {
            await integrationRef(tenantId).set(
              {
                financialAccountId: fa.id,
                financialAccountStatus: fa.status,
                updatedAt: new Date().toISOString()
              },
              { merge: true }
            );
            integration = {
              ...integration,
              financialAccountId: fa.id,
              financialAccountStatus: fa.status
            };
          }
        } catch (err: any) {
          throw Object.assign(
            new Error(err?.message || 'Could not create Financial Account.'),
            { status: 502 }
          );
        }
      }

      let fundedCents: number | null = null;
      if (integration.financialAccountId) {
        fundedCents = await fundSandboxFinancialAccount(
          stripe,
          account.id,
          integration.financialAccountId,
          100_000
        );
      }

      res.json({
        accountId: account.id,
        chargesEnabled: Boolean(integration.chargesEnabled),
        treasuryCapability: integration.treasuryCapability,
        financialAccountId: integration.financialAccountId || null,
        treasuryReady:
          integration.treasuryCapability === 'active' &&
          Boolean(integration.financialAccountId),
        fundedCents,
        testMode: true
      });
    })
  );

  app.post('/pay/:token/view', (req, res) => {
    void (async () => {
      try {
        const located = await locatePayToken(String(req.params.token || ''));
        if (!located) {
          res.status(404).end();
          return;
        }
        await markInvoiceViewed(located.tenantId, located.documentId);
        res.status(204).end();
      } catch {
        if (!res.headersSent) res.status(204).end();
      }
    })();
  });

  const openPayCheckout = (req: Request, res: Response) => {
    void (async () => {
      try {
        if (!isFirebaseAdminConfigured()) {
          payLinkPage(res, 503, 'Pay links are unavailable right now.');
          return;
        }
        const located = await locatePayToken(String(req.params.token || ''));
        if (!located) {
          payLinkPage(res, 404, 'This pay link was not found.');
          return;
        }
        try {
          await markInvoiceViewed(located.tenantId, located.documentId);
        } catch (err) {
          console.error('[stripe] invoice view stamp failed', err);
        }
        let opened: { url: string } | null = null;
        let lastError: unknown;
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            opened = await openInvoiceCheckout({
              tenantId: located.tenantId,
              documentId: located.documentId,
              method: located.method,
              reuseOpen: true
            });
            break;
          } catch (err: any) {
            lastError = err;
            if (Number(err?.status) !== 409 || attempt === 4) throw err;
            await new Promise((resolve) => setTimeout(resolve, 800));
          }
        }
        if (!opened) throw lastError;
        res.redirect(302, opened.url);
      } catch (err: any) {
        const status = Number(err?.status) || 500;
        const raw = String(err?.message || '');
        const message =
          status < 500 && raw
            ? raw
            : 'This pay link could not be opened. Ask the nursery to send the invoice again.';
        if (!res.headersSent) payLinkPage(res, status === 400 ? 400 : status === 404 ? 404 : 500, message);
      }
    })();
  };

  app.get('/pay/:token/checkout', openPayCheckout);
  app.post('/pay/:token/checkout', openPayCheckout);

  app.get('/pay/:token/return', (req, res) => {
    void (async () => {
      try {
        if (!isFirebaseAdminConfigured()) {
          payLinkPage(res, 503, 'Pay links are unavailable right now.');
          return;
        }
        const token = String(req.params.token || '').trim();
        const located = await locatePayToken(token);
        if (!located) {
          payLinkPage(res, 404, 'This pay link was not found.');
          return;
        }
        const docSnap = await getAdminDb()
          .doc(`tenants/${located.tenantId}/documents/${located.documentId}`)
          .get();
        const tenantSnap = await getAdminDb().doc(`tenants/${located.tenantId}`).get();
        const doc = docSnap.data() || {};
        const nursery = String(tenantSnap.data()?.name || 'Nursery').trim() || 'Nursery';
        const number = String(doc.documentNumber || '').trim();
        const retryUrl = `/pay/${encodeURIComponent(token)}`;
        if (String(req.query.canceled || '') === '1') {
          payReturnPage(res, { nursery, number, outcome: 'canceled', retryUrl });
          return;
        }

        const sessionId = String(req.query.session_id || '').trim();
        let outcome: 'received' | 'duplicate' | 'submitted' | 'unknown' = 'unknown';
        let amount = '';
        if (sessionId.startsWith('cs_')) {
          try {
            const stripe = getStripe();
            const integration = await loadIntegration(located.tenantId);
            const session = await retrieveCheckoutSession(
              stripe,
              sessionId,
              integration?.accountId || String(doc.stripeConnectedAccountId || '')
            );
            if (
              session &&
              sessionMatchesDocument(session, located.tenantId, located.documentId)
            ) {
              const paymentIntentId =
                typeof session.payment_intent === 'string'
                  ? session.payment_intent
                  : session.payment_intent?.id;
              if (session.payment_status === 'paid') {
                const applied = await markDocumentPaid({
                  tenantId: located.tenantId,
                  documentId: located.documentId,
                  sessionId: session.id,
                  paymentIntentId,
                  amountTotal: session.amount_total,
                  ...checkoutAmountMeta(session)
                });
                outcome = applied === 'duplicate' ? 'duplicate' : 'received';
              } else if (
                checkoutPaymentIsProcessing(session) ||
                session.status === 'complete'
              ) {
                const refunded = await refundIfAlreadyCovered({
                  tenantId: located.tenantId,
                  documentId: located.documentId,
                  sessionId: session.id,
                  paymentIntentId,
                  connectedAccountId:
                    integration?.accountId || String(doc.stripeConnectedAccountId || '')
                });
                outcome = refunded ? 'duplicate' : 'submitted';
                if (!refunded) await markDocumentPaymentPending(located.tenantId, located.documentId);
              }
              if (typeof session.amount_total === 'number' && outcome !== 'unknown') {
                amount = (session.amount_total / 100).toLocaleString('en-US', {
                  style: 'currency',
                  currency: 'USD'
                });
              }
            }
          } catch (err) {
            console.warn('[stripe] pay return status', err);
          }
        }
        payReturnPage(res, { nursery, number, outcome, amount });
      } catch (err) {
        console.error('[stripe] pay return page failed', err);
        if (!res.headersSent) {
          payLinkPage(
            res,
            500,
            'If you finished paying, you can close this page. The nursery will see the payment.'
          );
        }
      }
    })();
  });

  app.get('/pay/:token', (req, res) => {
    void (async () => {
      try {
        if (!isFirebaseAdminConfigured()) {
          payLinkPage(res, 503, 'Pay links are unavailable right now.');
          return;
        }
        const token = String(req.params.token || '').trim();
        const located = await locatePayToken(token);
        if (!located) {
          payLinkPage(res, 404, 'This pay link was not found.');
          return;
        }
        const docSnap = await getAdminDb()
          .doc(`tenants/${located.tenantId}/documents/${located.documentId}`)
          .get();
        const tenantSnap = await getAdminDb().doc(`tenants/${located.tenantId}`).get();
        const doc = docSnap.data() || {};
        const nursery = String(tenantSnap.data()?.name || 'Nursery').trim() || 'Nursery';
        const number = String(doc.documentNumber || '').trim();
        const grand = Number(doc.grandTotal);
        const paidCents =
          typeof doc.stripePaidAmountCents === 'number' && Number.isFinite(doc.stripePaidAmountCents)
            ? Math.max(0, doc.stripePaidAmountCents)
            : doc.paymentStatus === 'paid' && Number.isFinite(grand)
              ? Math.round(grand * 100)
              : 0;
        const balance =
          Number.isFinite(grand) ? Math.max(0, grand - paidCents / 100) : null;
        const alreadyPaid = doc.paymentStatus === 'paid' || (balance != null && balance < 0.5);
        payLinkLanding(res, {
          token,
          nursery,
          number,
          balance,
          alreadyPaid
        });
      } catch (err: any) {
        const status = Number(err?.status) || 500;
        const raw = String(err?.message || '');
        const message =
          status < 500 && raw
            ? raw
            : 'This pay link could not be opened. Ask the nursery to send the invoice again.';
        if (!res.headersSent) payLinkPage(res, status === 400 ? 400 : status === 404 ? 404 : 500, message);
      }
    })();
  });

  app.post('/api/stripe/statement-pay-links', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '').trim();
      const documentIds = Array.isArray(req.body?.documentIds)
        ? [
            ...new Set(
              req.body.documentIds
                .map((id: unknown) => String(id || '').trim())
                .filter((id: string) => id.length > 0 && id.length < 120)
            )
          ].slice(0, 80)
        : [];
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertCanEmailInvoices(tenantId, uid);
      const links: Record<string, string> = {};
      if (documentIds.length === 0) {
        res.json({ links });
        return;
      }
      const integration = await loadIntegration(tenantId);
      if (!integration?.accountId || !integration.chargesEnabled) {
        res.json({ links });
        return;
      }
      const tenantSnap = await getAdminDb().doc(`tenants/${tenantId}`).get();
      const tenantData = tenantSnap.data() || {};
      const payMethod = cardFeePilotTenant({
        id: tenantId,
        name: tenantData.name,
        publicAvailabilitySlug: tenantData.publicAvailabilitySlug
      })
        ? 'ach'
        : 'both';
      for (const documentId of documentIds) {
        const snap = await getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`).get();
        if (!snap.exists) continue;
        const doc = snap.data() || {};
        if (doc.type !== 'invoice' || doc.paymentStatus === 'paid' || doc.paymentStatus === 'pending') continue;
        const grand = Number(doc.grandTotal);
        if (!Number.isFinite(grand) || grand <= 0) continue;
        const grandCents = Math.round(grand * 100);
        const paidCents =
          typeof doc.stripePaidAmountCents === 'number' && Number.isFinite(doc.stripePaidAmountCents)
            ? Math.max(0, Math.round(doc.stripePaidAmountCents))
            : 0;
        if (grandCents - Math.min(paidCents, grandCents) < 50) continue;
        const token = await ensureCustomerPayToken(tenantId, documentId, doc, payMethod);
        links[documentId] = customerPayUrl(token);
      }
      res.json({ links });
    })
  );

  app.post('/api/stripe/create-checkout', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const documentId = String(req.body?.documentId || '');
      if (!tenantId || !documentId) {
        res.status(400).json({ error: 'tenantId and documentId are required.' });
        return;
      }
      await assertStripeOwner(tenantId, uid);

      const opened = await openInvoiceCheckout({
        tenantId,
        documentId,
        method: req.body?.method
      });
      res.json(opened);
    })
  );

  /**
   * Sync paid status from Stripe when webhooks are delayed/missing.
   * Supports both destination charges (platform session) and older direct-charge sessions.
   */
  app.post('/api/stripe/confirm-payment', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const documentId = String(req.body?.documentId || '');
      const sessionId = String(req.body?.sessionId || '').trim();
      if (!tenantId || !documentId) {
        res.status(400).json({ error: 'tenantId and documentId are required.' });
        return;
      }
      await assertStripeOwner(tenantId, uid);

      const integration = await loadIntegration(tenantId);
      if (!integration?.accountId) {
        throw Object.assign(new Error('Stripe is not connected for this nursery.'), {
          status: 400
        });
      }

      const docRef = getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`);
      const snap = await docRef.get();
      if (!snap.exists) {
        throw Object.assign(new Error('Invoice document not found.'), { status: 404 });
      }
      const doc = snap.data() || {};
      if (doc.paymentStatus === 'paid') {
        res.json({
          paid: true,
          alreadyPaid: true,
          paidAt: doc.paidAt || null
        });
        return;
      }

      const connectedAccountId =
        String(doc.stripeConnectedAccountId || integration.accountId || '') || null;
      const checkoutSessionId =
        sessionId ||
        String(doc.stripeCheckoutSessionId || '') ||
        String(doc.stripeCardCheckoutSessionId || '');

      const stripe = getStripe();
      const session = await findPaidCheckoutForDocument({
        stripe,
        tenantId,
        documentId,
        preferredSessionId: checkoutSessionId || undefined,
        connectedAccountId
      });

      if (!session || session.payment_status !== 'paid') {
        const preferred = checkoutSessionId
          ? await retrieveCheckoutSession(stripe, checkoutSessionId, connectedAccountId)
          : null;
        const processing = checkoutPaymentIsProcessing(preferred);
        if (processing) {
          await markDocumentPaymentPending(tenantId, documentId);
        } else {
          await clearStalePaymentPending(tenantId, documentId);
        }
        res.json({
          paid: false,
          paymentStatus: processing ? 'processing' : preferred?.payment_status || 'unpaid',
          sessionStatus: preferred?.status || null,
          hint: processing
            ? 'The bank payment is processing. Stripe has not marked it paid yet.'
            : 'No paid Checkout/PaymentIntent found for this invoice yet. Create a new pay link after this deploy, complete payment, then Refresh again.'
        });
        return;
      }

      const pi =
        typeof session.payment_intent === 'string'
          ? session.payment_intent
          : session.payment_intent?.id;

      await markDocumentPaid({
        tenantId,
        documentId,
        sessionId: session.id?.startsWith('cs_') ? session.id : checkoutSessionId || session.id,
        paymentIntentId: pi || undefined,
        amountTotal: session.amount_total,
        ...checkoutAmountMeta(session)
      });

      res.json({
        paid: true,
        alreadyPaid: false,
        sessionId: session.id,
        amountTotal: session.amount_total
      });
    })
  );

  app.post('/api/stripe/pay-bill', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '').trim();
      const singleBillId = String(req.body?.billId || '').trim();
      const billIdsRaw = Array.isArray(req.body?.billIds) ? req.body.billIds : [];
      const billIds = [
        ...new Set(
          [singleBillId, ...billIdsRaw.map((id: unknown) => String(id || '').trim())].filter(
            Boolean
          )
        )
      ];

      if (!tenantId || billIds.length === 0) {
        res.status(400).json({ error: 'tenantId and billId(s) are required.' });
        return;
      }
      await assertStripeOwner(tenantId, uid);

      const integration = await loadIntegration(tenantId);
      if (!integration?.accountId) {
        throw Object.assign(new Error('Connect Stripe for this nursery in Team settings first.'), {
          status: 400
        });
      }
      if (integration.treasuryCapability !== 'active' || !integration.financialAccountId) {
        throw Object.assign(
          new Error(
            'Stripe Treasury is not ready. In Team → Stripe, enable vendor ACH (Treasury) and finish onboarding.'
          ),
          { status: 400 }
        );
      }

      type BillRow = {
        id: string;
        status?: string;
        vendorId?: string;
        vendorName?: string;
        billNumber?: string;
        grandTotal?: number;
        stripeOutboundPaymentId?: string;
        checkbookPaymentId?: string;
      };

      const bills: BillRow[] = [];
      for (const billId of billIds) {
        const billSnap = await getAdminDb().doc(`tenants/${tenantId}/vendorBills/${billId}`).get();
        if (!billSnap.exists) {
          throw Object.assign(new Error(`Vendor bill not found (${billId}).`), { status: 404 });
        }
        bills.push({ id: billId, ...(billSnap.data() as Omit<BillRow, 'id'>) });
      }

      for (const bill of bills) {
        if (bill.status === 'paid') {
          throw Object.assign(
            new Error(`Bill ${bill.billNumber || bill.id} is already marked paid.`),
            { status: 400 }
          );
        }
        if (
          bill.status === 'payment_pending' &&
          (bill.stripeOutboundPaymentId || bill.checkbookPaymentId)
        ) {
          throw Object.assign(
            new Error(
              `Bill ${bill.billNumber || bill.id} already has an ACH payment in progress. Refresh status instead.`
            ),
            { status: 400 }
          );
        }
      }

      const vendorIds = [
        ...new Set(bills.map((b) => String(b.vendorId || '').trim()).filter(Boolean))
      ];
      if (vendorIds.length !== 1) {
        throw Object.assign(new Error('All selected bills must be for the same vendor.'), {
          status: 400
        });
      }

      const amount = bills.reduce((sum, bill) => {
        const n = Number(bill.grandTotal || 0);
        return sum + (Number.isFinite(n) ? n : 0);
      }, 0);
      if (!Number.isFinite(amount) || amount <= 0) {
        throw Object.assign(new Error('Combined bill total must be greater than zero.'), {
          status: 400
        });
      }
      const amountCents = Math.round(amount * 100);
      if (amountCents < 1) {
        throw Object.assign(new Error('Payment amount is too small.'), { status: 400 });
      }

      const vendorId = vendorIds[0];
      const vendorSnap = await getAdminDb().doc(`tenants/${tenantId}/vendors/${vendorId}`).get();
      if (!vendorSnap.exists) {
        throw Object.assign(new Error('Vendor not found.'), { status: 404 });
      }
      const vendor = vendorSnap.data() as {
        name?: string;
        bankRoutingNumber?: string;
        bankAccountNumber?: string;
        bankAccountLast4?: string;
        bankAccountHolderName?: string;
        bankAccountType?: string;
        contactName?: string;
      };

      const routing = String(vendor.bankRoutingNumber || '').replace(/\D/g, '');
      const accountNumber = String(vendor.bankAccountNumber || '').replace(/\s/g, '');
      if (routing.length !== 9 || accountNumber.length < 4) {
        throw Object.assign(
          new Error(
            'Add the vendor’s bank routing and account numbers in Purchasing → Vendors before paying via ACH.'
          ),
          { status: 400 }
        );
      }

      const vendorName = String(vendor.name || bills[0]?.vendorName || 'Vendor');
      const holderName = String(
        vendor.bankAccountHolderName || vendor.contactName || vendorName
      ).trim();
      const accountType =
        String(vendor.bankAccountType || 'checking').toLowerCase() === 'savings'
          ? 'savings'
          : 'checking';
      const last4 =
        String(vendor.bankAccountLast4 || '').replace(/\D/g, '').slice(-4) ||
        accountNumber.replace(/\D/g, '').slice(-4);

      const billNumbers = bills
        .map((b) => String(b.billNumber || b.id).trim())
        .filter(Boolean)
        .slice(0, 6);
      const description =
        bills.length === 1
          ? `Bill ${billNumbers[0] || bills[0].id}`.slice(0, 500)
          : `Bills ${billNumbers.join(', ')}${
              bills.length > billNumbers.length ? '…' : ''
            }`.slice(0, 500);

      const stripe = getStripe();
      const opts = { stripeAccount: integration.accountId };

      let outbound: Stripe.Treasury.OutboundPayment;
      try {
        outbound = await stripe.treasury.outboundPayments.create(
          {
            financial_account: integration.financialAccountId,
            amount: amountCents,
            currency: 'usd',
            description,
            statement_descriptor: 'VENDORACH',
            destination_payment_method_data: {
              type: 'us_bank_account',
              us_bank_account: {
                routing_number: routing,
                account_number: accountNumber,
                account_holder_type: 'company',
                account_type: accountType
              },
              billing_details: {
                name: holderName.slice(0, 200)
              }
            },
            destination_payment_method_options: {
              us_bank_account: {
                network: 'ach'
              }
            },
            end_user_details: {
              present: true,
              ip_address: clientIp(req)
            },
            metadata: {
              tenantId,
              billIds: billIds.join(',').slice(0, 450),
              nurseryos: '1'
            }
          },
          opts
        );
      } catch (err: any) {
        const msg = String(err?.message || 'Stripe ACH payment failed.');
        throw Object.assign(
          new Error(
            /insufficient|balance|funds/i.test(msg)
              ? `${msg} Fund this nursery’s Stripe Financial Account (Treasury) before paying vendors.`
              : msg
          ),
          { status: 400 }
        );
      }

      const now = new Date().toISOString();
      const batch = getAdminDb().batch();
      for (const bill of bills) {
        batch.set(
          getAdminDb().doc(`tenants/${tenantId}/vendorBills/${bill.id}`),
          {
            status: 'payment_pending',
            paymentMethod: 'ach',
            paymentReference: outbound.id,
            stripeOutboundPaymentId: outbound.id,
            stripeOutboundPaymentStatus: outbound.status || 'processing',
            stripeAchLast4: last4 || null,
            stripePaymentError: null,
            updatedAt: now
          },
          { merge: true }
        );
      }
      await batch.commit();

      // If Stripe already posted (rare/fast sandbox), apply immediately
      if (outbound.status === 'posted') {
        for (const bill of bills) {
          await applyOutboundPaymentToBill({
            tenantId,
            billId: bill.id,
            paymentId: outbound.id,
            stripeStatus: 'posted'
          });
        }
      }

      res.json({
        paymentId: outbound.id,
        status: outbound.status,
        amount: amountCents / 100,
        billIds,
        billCount: bills.length,
        vendorName,
        last4: last4 || null,
        provider: 'stripe'
      });
    })
  );

  app.post('/api/stripe/refresh-bill', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '').trim();
      const billId = String(req.body?.billId || '').trim();
      if (!tenantId || !billId) {
        res.status(400).json({ error: 'tenantId and billId are required.' });
        return;
      }
      await assertStripeOwner(tenantId, uid);

      const integration = await loadIntegration(tenantId);
      if (!integration?.accountId) {
        throw Object.assign(new Error('Stripe is not connected for this nursery.'), {
          status: 400
        });
      }

      const billRef = getAdminDb().doc(`tenants/${tenantId}/vendorBills/${billId}`);
      const billSnap = await billRef.get();
      if (!billSnap.exists) {
        throw Object.assign(new Error('Vendor bill not found.'), { status: 404 });
      }
      const bill = billSnap.data() as {
        stripeOutboundPaymentId?: string;
      };
      const paymentId = String(bill.stripeOutboundPaymentId || '').trim();
      if (!paymentId) {
        throw Object.assign(new Error('This bill has no Stripe ACH payment to refresh.'), {
          status: 400
        });
      }

      const stripe = getStripe();
      const payment = await stripe.treasury.outboundPayments.retrieve(paymentId, {
        stripeAccount: integration.accountId
      });

      await applyOutboundPaymentToBill({
        tenantId,
        billId,
        paymentId: payment.id,
        stripeStatus: String(payment.status || ''),
        failureMessage:
          payment.status === 'failed'
            ? 'ACH payment failed'
            : payment.status === 'returned'
              ? String(payment.returned_details?.code || 'ACH payment returned')
              : null
      });

      res.json({
        paymentId: payment.id,
        status: payment.status,
        provider: 'stripe'
      });
    })
  );
}
