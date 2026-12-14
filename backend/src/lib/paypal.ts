import { supabase } from './supabase.js';

/**
 * PayPal subscriptions (REST API, no SDK).
 *
 * Design rule: PayPal is the source of truth. Whenever something happens (the
 * customer comes back from PayPal, a webhook arrives, the customer cancels) we
 * re-read the subscription from PayPal and copy its state into our database
 * with syncPaypalSubscription(). Nothing is ever activated from data the
 * browser or a webhook body sent us.
 */

const clientId = process.env.PAYPAL_CLIENT_ID?.trim();
const clientSecret = process.env.PAYPAL_CLIENT_SECRET?.trim();
const mode = process.env.PAYPAL_MODE?.trim().toLowerCase() === 'live' ? 'live' : 'sandbox';

// PAYPAL_API_BASE exists for automated tests only.
const apiBase =
  process.env.PAYPAL_API_BASE?.trim().replace(/\/$/, '') ||
  (mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');

export const paypalConfigured = Boolean(clientId && clientSecret);

if (!paypalConfigured) {
  console.warn('⚠️ PayPal not configured. PayPal payments will be disabled.');
}

// Plan ids are created once in the PayPal dashboard and stored as env vars.
export const PAYPAL_PLANS: Record<string, string> = {
  individual_monthly: process.env.PAYPAL_INDIVIDUAL_MONTHLY_PLAN_ID?.trim() || '',
  individual_annual: process.env.PAYPAL_INDIVIDUAL_ANNUAL_PLAN_ID?.trim() || '',
  group_monthly: process.env.PAYPAL_GROUP_MONTHLY_PLAN_ID?.trim() || '',
  group_annual: process.env.PAYPAL_GROUP_ANNUAL_PLAN_ID?.trim() || '',
};

/** Plans that can actually be bought with PayPal right now. */
export function paypalAvailablePlans(): string[] {
  if (!paypalConfigured) return [];
  return Object.entries(PAYPAL_PLANS)
    .filter(([, id]) => id)
    .map(([plan]) => plan);
}

function planFromPaypalPlanId(planId: string | undefined): string | null {
  const match = Object.entries(PAYPAL_PLANS).find(([, id]) => id && id === planId);
  return match ? match[0] : null;
}

export class PaypalError extends Error {
  constructor(message: string, public status: number, public details?: unknown) {
    super(message);
  }
}

let cachedToken: { value: string; expiresAt: number } | null = null;

async function accessToken(): Promise<string> {
  if (!paypalConfigured) throw new PaypalError('PayPal not configured', 503);
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;

  const res = await fetch(`${apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new PaypalError('PayPal rejected the API credentials', 502, await res.text().catch(() => ''));
  }
  const data = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return cachedToken.value;
}

async function paypalFetch<T>(path: string, init: { method?: string; body?: string } = {}): Promise<T> {
  const res = await fetch(`${apiBase}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${await accessToken()}`,
      'Content-Type': 'application/json',
    },
    body: init.body,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new PaypalError(`PayPal request failed (${res.status})`, res.status === 404 ? 404 : 502, text);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

export interface PaypalSubscription {
  id: string;
  status: 'APPROVAL_PENDING' | 'APPROVED' | 'ACTIVE' | 'SUSPENDED' | 'CANCELLED' | 'EXPIRED';
  plan_id?: string;
  custom_id?: string;
  start_time?: string;
  billing_info?: {
    next_billing_time?: string;
    last_payment?: { time?: string };
  };
  links?: { href: string; rel: string }[];
}

export async function createPaypalSubscription(opts: {
  plan: string;
  userId: string;
  email: string;
  returnUrl: string;
  cancelUrl: string;
}): Promise<{ id: string; approveUrl: string }> {
  const planId = PAYPAL_PLANS[opts.plan];
  if (!planId) throw new PaypalError('This plan is not available with PayPal', 400);

  const sub = await paypalFetch<PaypalSubscription>('/v1/billing/subscriptions', {
    method: 'POST',
    body: JSON.stringify({
      plan_id: planId,
      custom_id: opts.userId, // how we find our user again later
      subscriber: { email_address: opts.email },
      application_context: {
        brand_name: 'Pronote AI',
        user_action: 'SUBSCRIBE_NOW',
        shipping_preference: 'NO_SHIPPING',
        return_url: opts.returnUrl,
        cancel_url: opts.cancelUrl,
      },
    }),
  });

  const approveUrl = sub.links?.find((l) => l.rel === 'approve')?.href;
  if (!approveUrl) throw new PaypalError('PayPal did not return an approval link', 502, sub);
  return { id: sub.id, approveUrl };
}

export function getPaypalSubscription(id: string): Promise<PaypalSubscription> {
  return paypalFetch<PaypalSubscription>(`/v1/billing/subscriptions/${encodeURIComponent(id)}`);
}

export async function cancelPaypalSubscription(id: string, reason: string): Promise<void> {
  await paypalFetch(`/v1/billing/subscriptions/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

/**
 * Ask PayPal whether a webhook really came from PayPal. The raw body is spliced
 * in untouched: re-serialising it can change the bytes and fail verification.
 */
export async function verifyPaypalWebhook(
  headers: Record<string, string | string[] | undefined>,
  rawBody: string
): Promise<boolean> {
  const webhookId = process.env.PAYPAL_WEBHOOK_ID?.trim();
  if (!webhookId) return false;
  const h = (name: string) => {
    const v = headers[name];
    return Array.isArray(v) ? v[0] : v;
  };
  const fields = {
    auth_algo: h('paypal-auth-algo'),
    cert_url: h('paypal-cert-url'),
    transmission_id: h('paypal-transmission-id'),
    transmission_sig: h('paypal-transmission-sig'),
    transmission_time: h('paypal-transmission-time'),
    webhook_id: webhookId,
  };
  if (Object.values(fields).some((v) => !v)) return false;

  const body = `${JSON.stringify(fields).slice(0, -1)},"webhook_event":${rawBody}}`;
  const result = await paypalFetch<{ verification_status?: string }>(
    '/v1/notifications/verify-webhook-signature',
    { method: 'POST', body }
  );
  return result.verification_status === 'SUCCESS';
}

export type SyncResult =
  | { ok: true; userId: string; status: 'active' | 'inactive' | 'pending'; plan: string | null }
  | { ok: false; reason: string };

/**
 * Copy one PayPal subscription's current state into our database.
 * `expectedUserId` (set when a signed-in user asks) refuses a subscription
 * that belongs to somebody else.
 */
export async function syncPaypalSubscription(
  subscriptionId: string,
  expectedUserId?: string
): Promise<SyncResult> {
  const sub = await getPaypalSubscription(subscriptionId);
  const userId = sub.custom_id;
  if (!userId) return { ok: false, reason: 'Subscription is not linked to a Pronote account' };
  if (expectedUserId && userId !== expectedUserId) {
    return { ok: false, reason: 'Subscription belongs to a different account' };
  }

  const plan = planFromPaypalPlanId(sub.plan_id);
  if (!plan) return { ok: false, reason: 'Subscription is for an unknown plan' };

  const { data: user } = await supabase.from('users').select('id').eq('id', userId).single();
  if (!user) return { ok: false, reason: 'Account not found' };

  if (sub.status === 'APPROVAL_PENDING' || sub.status === 'APPROVED') {
    return { ok: true, userId, status: 'pending', plan };
  }

  const periodStart = sub.billing_info?.last_payment?.time || sub.start_time || new Date().toISOString();
  const periodEnd = sub.billing_info?.next_billing_time || null;

  // A cancelled subscription keeps access until the time already paid for
  // runs out. PayPal drops next_billing_time on cancel, so fall back to the
  // period end we stored while it was active.
  let paidUntil = periodEnd;
  if (sub.status === 'CANCELLED' && !paidUntil) {
    const { data: existing } = await supabase
      .from('subscriptions')
      .select('current_period_end')
      .eq('paypal_subscription_id', sub.id)
      .maybeSingle();
    paidUntil = existing?.current_period_end ?? null;
  }
  const stillPaidFor = Boolean(paidUntil && new Date(paidUntil).getTime() > Date.now());

  const active = sub.status === 'ACTIVE' || (sub.status === 'CANCELLED' && stillPaidFor);
  const rowStatus =
    active ? 'active' : sub.status === 'SUSPENDED' ? 'past_due' : sub.status === 'CANCELLED' ? 'canceled' : 'inactive';

  const { error: upsertError } = await supabase.from('subscriptions').upsert(
    {
      user_id: userId,
      paypal_subscription_id: sub.id,
      payment_provider: 'paypal',
      plan,
      status: rowStatus,
      current_period_start: periodStart,
      current_period_end: paidUntil,
      cancel_at_period_end: sub.status === 'CANCELLED',
    },
    { onConflict: 'paypal_subscription_id' }
  );
  if (upsertError) throw upsertError;

  if (active) {
    const { error } = await supabase
      .from('users')
      .update({ subscription_status: 'active', subscription_plan: plan, paypal_subscription_id: sub.id })
      .eq('id', userId);
    if (error) throw error;
  } else {
    // Only switch the account off if THIS subscription is the one it runs on,
    // so an old cancelled PayPal subscription cannot disable a newer one.
    const { error } = await supabase
      .from('users')
      .update({ subscription_status: 'inactive', subscription_plan: null })
      .eq('id', userId)
      .eq('paypal_subscription_id', sub.id);
    if (error) throw error;
  }

  console.log(`PayPal subscription ${sub.id} synced: user ${userId}, ${sub.status} -> ${active ? 'active' : 'inactive'}`);
  return { ok: true, userId, status: active ? 'active' : 'inactive', plan };
}

/**
 * A cancelled PayPal subscription sends no further event when the paid time
 * runs out, so check on read: called whenever the user's subscription is
 * loaded.
 */
export async function expireEndedPaypalSubscription(userId: string): Promise<boolean> {
  const { data: rows } = await supabase
    .from('subscriptions')
    .select('id, paypal_subscription_id, current_period_end')
    .eq('user_id', userId)
    .eq('payment_provider', 'paypal')
    .eq('status', 'active')
    .eq('cancel_at_period_end', true);

  let expired = false;
  for (const row of rows ?? []) {
    if (!row.current_period_end || new Date(row.current_period_end).getTime() > Date.now()) continue;
    await supabase.from('subscriptions').update({ status: 'canceled' }).eq('id', row.id);
    await supabase
      .from('users')
      .update({ subscription_status: 'inactive', subscription_plan: null })
      .eq('id', userId)
      .eq('paypal_subscription_id', row.paypal_subscription_id);
    expired = true;
  }
  return expired;
}
