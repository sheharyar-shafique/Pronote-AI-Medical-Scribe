import type { Request } from 'express';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';

/**
 * API rate limiting.
 *
 * The old limiter allowed 100 requests per 15 minutes "per IP". In production
 * the API sits behind an AWS load balancer AND nginx, and Express was only
 * told to trust one of them, so `req.ip` was the load balancer's private
 * address (172.31.x.x) for every request. All users therefore shared a single
 * allowance of 100 requests, and once it ran out every call was answered with
 * 429, including the one that starts a recording. Clinicians saw a visit or two
 * work and the next one fail, on the website and in the mobile apps alike.
 *
 * Now:
 *   - a signed-in request is counted per USER, so one busy clinician (or a
 *     whole clinic behind one Wi-Fi address) can no longer use up anybody
 *     else's allowance;
 *   - a request without a valid token (login, signup, password reset) is
 *     still counted per IP, with the old, stricter allowance;
 *   - the number of trusted proxies is configurable (TRUST_PROXY_HOPS in
 *     src/index.ts), so that IP is the real client address.
 */

const WINDOW_MS = 15 * 60 * 1000;

// ~1 request every 1.5 s, sustained for 15 minutes. A recorded visit costs
// under ten requests; the note editor polls every 4 s (225 per window) while
// a note is processing. This leaves room for both, plus the website open in
// another tab, while still stopping a runaway client.
const SIGNED_IN_LIMIT = 600;

// Anonymous traffic is login/signup/reset attempts: keep it tight.
const ANONYMOUS_LIMIT = 100;

const userIdCache = new WeakMap<Request, string | null>();

/**
 * The user id from a VALID token, or null. The signature is checked so that a
 * made-up Authorization header cannot be used to dodge the per-IP limit.
 * (No database lookup here; the `authenticate` middleware still does that.)
 */
export function rateLimitUserId(req: Request): string | null {
  const cached = userIdCache.get(req);
  if (cached !== undefined) return cached;

  let userId: string | null = null;
  const secret = process.env.JWT_SECRET;
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ')
    ? header.slice('Bearer '.length).trim()
    : typeof req.query?.token === 'string'
      ? req.query.token
      : '';

  if (secret && token) {
    try {
      const decoded = jwt.verify(token, secret) as { userId?: unknown };
      if (typeof decoded.userId === 'string' && decoded.userId) {
        userId = decoded.userId;
      }
    } catch {
      // Expired or forged token: treat as anonymous.
    }
  }

  userIdCache.set(req, userId);
  return userId;
}

export const apiLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: (req) => (rateLimitUserId(req) ? SIGNED_IN_LIMIT : ANONYMOUS_LIMIT),
  keyGenerator: (req) => {
    const userId = rateLimitUserId(req);
    return userId ? `user:${userId}` : `ip:${req.ip}`;
  },
  standardHeaders: true,
  legacyHeaders: true,
  message: { error: 'Too many requests, please try again later.' },
});
