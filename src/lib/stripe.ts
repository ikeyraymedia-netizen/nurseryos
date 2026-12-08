import { auth } from '../firebase';

async function authHeaders(): Promise<HeadersInit> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in required.');
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };
}

async function readApiError(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const data = JSON.parse(text) as { error?: string };
    if (data?.error) return data.error;
  } catch {
    // non-JSON
  }
  if (text?.trim()) return text.trim().slice(0, 240);
  return `Request failed (${res.status})`;
}

export interface StripeStatus {
  connected: boolean;
  accountId: string | null;
  chargesEnabled: boolean;
  detailsSubmitted: boolean;
  payoutsEnabled: boolean;
  connectedAt: string | null;
  configured: boolean;
  testMode?: boolean;
  accountKind?: string | null;
  treasuryCapability?: string;
  financialAccountId?: string | null;
  financialAccountStatus?: string | null;
  treasuryReady?: boolean;
  treasuryPlatformAccess?: boolean | null;
  treasuryActivateUrl?: string | null;
  platformAccountId?: string | null;
  platformAccountName?: string | null;
  platformKeyHint?: string | null;
}

export async function fetchStripeStatus(tenantId: string): Promise<StripeStatus> {
  const res = await fetch(`/api/stripe/status?tenantId=${encodeURIComponent(tenantId)}`, {
    headers: await authHeaders()
  });
  if (!res.ok) throw new Error(await readApiError(res));
  return (await res.json()) as StripeStatus;
}

/** For Purchasing ACH routing — available to office (not only admin). */
export async function fetchStripeTreasuryReady(tenantId: string): Promise<boolean> {
  const res = await fetch(
    `/api/stripe/treasury-ready?tenantId=${encodeURIComponent(tenantId)}`,
    { headers: await authHeaders() }
  );
  if (!res.ok) return false;
  const data = (await res.json()) as { treasuryReady?: boolean };
  return Boolean(data.treasuryReady);
}

export async function startStripeConnect(tenantId: string): Promise<{
  onboardingUrl: string | null;
  accountId: string;
  chargesEnabled: boolean;
}> {
  const res = await fetch('/api/stripe/connect', {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify({ tenantId })
  });
  if (!res.ok) throw new Error(await readApiError(res));
  const data = (await res.json()) as {
    onboardingUrl?: string | null;
    accountId?: string;
    chargesEnabled?: boolean;
  };
  const chargesEnabled = Boolean(data?.chargesEnabled);
  const onboardingUrl = data?.onboardingUrl ? String(data.onboardingUrl) : null;
  if (!onboardingUrl && !chargesEnabled) {
    throw new Error('No Stripe onboarding URL returned.');
  }
  return {
    onboardingUrl,
    accountId: String(data.accountId || ''),
    chargesEnabled
  };
}

export async function enableStripeTreasury(tenantId: string): Promise<{
  treasuryReady: boolean;
  onboardingUrl: string | null;
  treasuryCapability: string;
}> {
  const res = await fetch('/api/stripe/enable-treasury', {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify({ tenantId })
  });
  if (!res.ok) throw new Error(await readApiError(res));
  const data = (await res.json()) as {
    treasuryReady?: boolean;
    onboardingUrl?: string | null;
    treasuryCapability?: string;
  };
  return {
    treasuryReady: Boolean(data.treasuryReady),
    onboardingUrl: data.onboardingUrl ? String(data.onboardingUrl) : null,
    treasuryCapability: String(data.treasuryCapability || 'unrequested')
  };
}

/** Sandbox-only: recreate Custom Connect + Treasury FA + $1,000 test funds. */
export async function sandboxOnboardTreasury(tenantId: string): Promise<{
  treasuryReady: boolean;
  accountId: string;
  financialAccountId: string | null;
  fundedCents: number | null;
}> {
  const res = await fetch('/api/stripe/sandbox-onboard-treasury', {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify({ tenantId })
  });
  if (!res.ok) throw new Error(await readApiError(res));
  const data = (await res.json()) as {
    treasuryReady?: boolean;
    accountId?: string;
    financialAccountId?: string | null;
    fundedCents?: number | null;
  };
  return {
    treasuryReady: Boolean(data.treasuryReady),
    accountId: String(data.accountId || ''),
    financialAccountId: data.financialAccountId ? String(data.financialAccountId) : null,
    fundedCents: typeof data.fundedCents === 'number' ? data.fundedCents : null
  };
}

export interface StripeDashboardSession {
  clientSecret: string;
  publishableKey: string;
  sections: { disputes: boolean; methods: boolean };
}

/** One-time secret for the embedded Stripe dashboard. Connect.js asks for a fresh one when it expires. */
export async function createStripeDashboardSession(
  tenantId: string
): Promise<StripeDashboardSession> {
  const res = await fetch('/api/stripe/account-session', {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify({ tenantId })
  });
  if (!res.ok) throw new Error(await readApiError(res));
  const data = (await res.json()) as {
    clientSecret?: string;
    publishableKey?: string;
    sections?: { disputes?: boolean; methods?: boolean };
  };
  const clientSecret = String(data.clientSecret || '');
  const publishableKey = String(data.publishableKey || '');
  if (!clientSecret || !publishableKey) {
    throw new Error('Stripe did not return a dashboard session.');
  }
  return {
    clientSecret,
    publishableKey,
    sections: {
      disputes: Boolean(data.sections?.disputes),
      methods: Boolean(data.sections?.methods)
    }
  };
}

export async function disconnectStripe(tenantId: string): Promise<void> {
  const res = await fetch('/api/stripe/disconnect', {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify({ tenantId })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as any)?.error || 'Failed to disconnect Stripe.');
}

/** Address on the invoice email. It stays valid after the Stripe page expires. */
export function invoicePayPageUrl(token: string | null | undefined): string | null {
  const trimmed = String(token || '').trim();
  if (!trimmed || typeof window === 'undefined') return null;
  return `${window.location.origin.replace(/\/$/, '')}/pay/${encodeURIComponent(trimmed)}`;
}

/** Lasting pay link for each open invoice on a statement. Does not charge the customer. */
export async function fetchStatementPayLinks(
  tenantId: string,
  documentIds: string[]
): Promise<Record<string, string>> {
  const ids = [...new Set(documentIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (!ids.length) return {};
  const res = await fetch('/api/stripe/statement-pay-links', {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify({ tenantId, documentIds: ids })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.links || typeof data.links !== 'object') return {};
  const links: Record<string, string> = {};
  for (const [id, url] of Object.entries(data.links as Record<string, unknown>)) {
    if (typeof url === 'string' && url.startsWith('https://')) links[id] = url;
  }
  return links;
}

export async function createInvoiceCheckout(params: {
  tenantId: string;
  documentId: string;
  method?: 'ach' | 'card';
}): Promise<{ url: string; sessionId: string }> {
  const res = await fetch('/api/stripe/create-checkout', {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(params)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || 'Failed to create Stripe checkout.');
  const url = String(data?.durableUrl || data?.url || '');
  if (!url) throw new Error('No checkout URL returned.');
  return { url, sessionId: String(data.sessionId || '') };
}

/** Sync invoice paid status after Checkout redirect (or when webhook is delayed/missing). */
export async function confirmInvoicePayment(params: {
  tenantId: string;
  documentId: string;
  sessionId?: string;
}): Promise<{
  paid: boolean;
  alreadyPaid?: boolean;
  paymentStatus?: string;
  hint?: string;
}> {
  const res = await fetch('/api/stripe/confirm-payment', {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(params)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as any)?.error || 'Failed to confirm Stripe payment.');
  return data as {
    paid: boolean;
    alreadyPaid?: boolean;
    paymentStatus?: string;
    hint?: string;
  };
}

export async function payVendorBillStripeAch(params: {
  tenantId: string;
  billId?: string;
  billIds?: string[];
}): Promise<{
  paymentId: string;
  status: string;
  amount: number;
  billIds?: string[];
  billCount?: number;
  vendorName?: string;
  last4?: string | null;
  provider: 'stripe';
}> {
  const res = await fetch('/api/stripe/pay-bill', {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(params)
  });
  if (!res.ok) throw new Error(await readApiError(res));
  return (await res.json()) as {
    paymentId: string;
    status: string;
    amount: number;
    billIds?: string[];
    billCount?: number;
    vendorName?: string;
    last4?: string | null;
    provider: 'stripe';
  };
}

export async function refreshVendorBillStripePayment(params: {
  tenantId: string;
  billId: string;
}): Promise<{ paymentId: string; status: string | null; provider: 'stripe' }> {
  const res = await fetch('/api/stripe/refresh-bill', {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(params)
  });
  if (!res.ok) throw new Error(await readApiError(res));
  return (await res.json()) as {
    paymentId: string;
    status: string | null;
    provider: 'stripe';
  };
}
