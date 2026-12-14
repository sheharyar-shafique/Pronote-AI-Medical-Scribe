import { Router, Request, Response } from 'express';
import { supabase } from '../lib/supabase.js';
import { stripe, STRIPE_PRICES } from '../lib/stripe.js';
import Stripe from 'stripe';
import { paypalConfigured, verifyPaypalWebhook, syncPaypalSubscription } from '../lib/paypal.js';

const router = Router();

// POST /api/webhooks/stripe - Handle Stripe webhooks
router.post('/stripe', async (req: Request, res: Response) => {
  if (!stripe) {
    console.warn('Stripe not configured, ignoring webhook');
    res.status(200).json({ received: true });
    return;
  }

  const sig = req.headers['stripe-signature'] as string;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret) {
    console.error('Stripe webhook secret not configured');
    res.status(500).json({ error: 'Webhook secret not configured' });
    return;
  }

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error('Webhook signature verification failed:', err);
    res.status(400).json({ error: 'Webhook signature verification failed' });
    return;
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        await handleCheckoutComplete(session);
        break;
      }

      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionUpdate(subscription);
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionDeleted(subscription);
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        await handlePaymentFailed(invoice);
        break;
      }

      case 'invoice.payment_succeeded': {
        const invoice = event.data.object as Stripe.Invoice;
        await handlePaymentSucceeded(invoice);
        break;
      }

      default:
        console.log(`Unhandled event type: ${event.type}`);
    }

    res.status(200).json({ received: true });
  } catch (error) {
    console.error('Webhook handler error:', error);
    res.status(500).json({ error: 'Webhook handler failed' });
  }
});

// POST /api/webhooks/paypal - Handle PayPal webhooks
// The event is only a signal: after checking it really came from PayPal we
// re-read the subscription from PayPal and copy its state.
router.post('/paypal', async (req: Request, res: Response) => {
  if (!paypalConfigured) {
    console.warn('PayPal not configured, ignoring webhook');
    res.status(200).json({ received: true });
    return;
  }

  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  let event: { event_type?: string; resource?: { id?: string; billing_agreement_id?: string } };
  try {
    event = JSON.parse(rawBody);
  } catch {
    res.status(400).json({ error: 'Invalid payload' });
    return;
  }

  try {
    if (!(await verifyPaypalWebhook(req.headers, rawBody))) {
      console.error('PayPal webhook verification failed');
      res.status(400).json({ error: 'Webhook signature verification failed' });
      return;
    }

    const type = event.event_type || '';
    // Subscription events carry the subscription as the resource; payment
    // events carry a sale that points to it.
    const subscriptionId = type.startsWith('BILLING.SUBSCRIPTION.')
      ? event.resource?.id
      : type.startsWith('PAYMENT.SALE.')
        ? event.resource?.billing_agreement_id
        : undefined;

    if (subscriptionId) {
      const result = await syncPaypalSubscription(subscriptionId);
      if (!result.ok) console.warn(`PayPal webhook ${type} for ${subscriptionId}: ${result.reason}`);
    } else {
      console.log(`Unhandled PayPal event type: ${type}`);
    }

    res.status(200).json({ received: true });
  } catch (error) {
    console.error('PayPal webhook handler error:', error);
    res.status(500).json({ error: 'Webhook handler failed' }); // PayPal retries
  }
});

async function handleCheckoutComplete(session: Stripe.Checkout.Session) {
  const userId = session.metadata?.userId;
  const plan = session.metadata?.plan;

  if (!userId || !plan) {
    console.error('Missing metadata in checkout session');
    return;
  }

  // Update user subscription status
  await supabase
    .from('users')
    .update({
      subscription_status: 'active',
      subscription_plan: plan,
      stripe_customer_id: session.customer as string,
    })
    .eq('id', userId);

  console.log(`Checkout completed for user ${userId}, plan: ${plan}`);
}

async function handleSubscriptionUpdate(subscription: Stripe.Subscription) {
  const customerId = subscription.customer as string;

  // Find user by Stripe customer ID
  const { data: user } = await supabase
    .from('users')
    .select('id')
    .eq('stripe_customer_id', customerId)
    .single();

  if (!user) {
    console.error('User not found for customer:', customerId);
    return;
  }

  // Map Stripe status to our status
  let status: 'active' | 'inactive' | 'trial' = 'inactive';
  if (subscription.status === 'active') status = 'active';
  else if (subscription.status === 'trialing') status = 'trial';

  const priceId = subscription.items.data[0]?.price.id;
  const plan = getPlanFromPriceId(priceId);

  // Update or create subscription record
  await supabase
    .from('subscriptions')
    .upsert({
      user_id: user.id,
      stripe_subscription_id: subscription.id,
      plan,
      status,
      current_period_start: new Date(subscription.current_period_start * 1000).toISOString(),
      current_period_end: new Date(subscription.current_period_end * 1000).toISOString(),
      cancel_at_period_end: subscription.cancel_at_period_end,
    }, { onConflict: 'stripe_subscription_id' });

  // Update user status AND plan
  await supabase
    .from('users')
    .update({ subscription_status: status, subscription_plan: plan })
    .eq('id', user.id);

  console.log(`Subscription updated for user ${user.id}, plan: ${plan}, status: ${status}`);
}

async function handleSubscriptionDeleted(subscription: Stripe.Subscription) {
  const customerId = subscription.customer as string;

  // Find user by Stripe customer ID
  const { data: user } = await supabase
    .from('users')
    .select('id')
    .eq('stripe_customer_id', customerId)
    .single();

  if (!user) {
    console.error('User not found for customer:', customerId);
    return;
  }

  // Update subscription record
  await supabase
    .from('subscriptions')
    .update({ status: 'canceled' })
    .eq('stripe_subscription_id', subscription.id);

  // Update user status
  await supabase
    .from('users')
    .update({ 
      subscription_status: 'inactive',
      subscription_plan: null,
    })
    .eq('id', user.id);

  console.log(`Subscription canceled for user ${user.id}`);
}

async function handlePaymentFailed(invoice: Stripe.Invoice) {
  const customerId = invoice.customer as string;

  const { data: user } = await supabase
    .from('users')
    .select('id')
    .eq('stripe_customer_id', customerId)
    .single();

  if (!user) return;

  // Update subscription status to past_due
  await supabase
    .from('subscriptions')
    .update({ status: 'past_due' })
    .eq('user_id', user.id)
    .not('stripe_subscription_id', 'is', null); // leave PayPal rows alone

  console.log(`Payment failed for user ${user.id}`);
}

async function handlePaymentSucceeded(invoice: Stripe.Invoice) {
  const customerId = invoice.customer as string;

  const { data: user } = await supabase
    .from('users')
    .select('id')
    .eq('stripe_customer_id', customerId)
    .single();

  if (!user) return;

  // Ensure subscription is active
  await supabase
    .from('users')
    .update({ subscription_status: 'active' })
    .eq('id', user.id);

  await supabase
    .from('subscriptions')
    .update({ status: 'active' })
    .eq('user_id', user.id)
    .not('stripe_subscription_id', 'is', null); // leave PayPal rows alone

  console.log(`Payment succeeded for user ${user.id}`);
}

// Map Stripe price ID → plan name using env vars (no hardcoding)
function getPlanFromPriceId(priceId: string): string {
  const entries = Object.entries(STRIPE_PRICES) as [string, string][];
  const match = entries.find(([, id]) => id && id === priceId);
  return match ? match[0] : 'individual_monthly'; // default fallback
}

export default router;
