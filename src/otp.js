'use strict';
const crypto = require('crypto');

const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_SENDS_PER_HOUR = 5;

// 6 digits from a cryptographically secure generator (no modulo bias).
const generateOtp = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

// Keyed hash. The user id is part of the message so a code can't be replayed for another account.
const hashOtp = (secret, userId, otp) =>
  crypto.createHmac('sha256', secret).update(`otp:${userId}:${otp}`).digest('hex');

function createOtps(db, secret) {
  const now = () => new Date().toISOString();

  // Invalidates every earlier unused code for this user and stores a fresh one.
  const issue = (userId) => db.transaction(async (tx) => {
    const otp = generateOtp();
    await tx.run('UPDATE email_otps SET used_at = ? WHERE user_id = ? AND used_at IS NULL', now(), userId);
    await tx.run('INSERT INTO email_otps (user_id, otp_hash, expires_at) VALUES (?, ?, ?)',
      userId, hashOtp(secret, userId, otp), new Date(Date.now() + OTP_TTL_MS).toISOString());
    return otp;
  });

  // Why a resend would be refused right now, or null if it is fine.
  async function resendBlock(userId) {
    const last = await db.get('SELECT created_at FROM email_otps WHERE user_id = ? ORDER BY id DESC LIMIT 1', userId);
    if (last && Date.now() - Date.parse(last.created_at) < RESEND_COOLDOWN_MS)
      return 'We just sent a code. Please wait a minute before asking for another.';
    const { n } = await db.get('SELECT COUNT(*) AS n FROM email_otps WHERE user_id = ? AND created_at > ?',
      userId, new Date(Date.now() - 3600 * 1000).toISOString());
    if (n >= MAX_SENDS_PER_HOUR) return 'Too many codes requested. Please try again in an hour.';
    return null;
  }

  // Checks a submitted code. Returns { ok: true } or { ok: false, reason, attemptsLeft? }.
  // The whole check runs in one transaction so attempts and the success update can't race.
  const verify = (userId, submitted) => db.transaction(async (tx) => {
    // FOR UPDATE: two simultaneous guesses must queue up, or they could dodge the attempt counter.
    const row = await tx.get('SELECT id, otp_hash, expires_at, attempts FROM email_otps WHERE user_id = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE', userId);
    if (!row) return { ok: false, reason: 'expired' };
    if (Date.parse(row.expires_at) <= Date.now()) return { ok: false, reason: 'expired' };
    if (row.attempts >= MAX_ATTEMPTS) return { ok: false, reason: 'locked' };

    const expected = Buffer.from(row.otp_hash, 'hex');
    const actual = Buffer.from(hashOtp(secret, userId, submitted), 'hex');
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      await tx.run('UPDATE email_otps SET attempts = attempts + 1 WHERE id = ?', row.id);
      const left = MAX_ATTEMPTS - (row.attempts + 1);
      return left <= 0 ? { ok: false, reason: 'locked' } : { ok: false, reason: 'wrong', attemptsLeft: left };
    }

    const t = now();
    await tx.run('UPDATE email_otps SET used_at = ? WHERE id = ?', t, row.id);
    await tx.run('UPDATE users SET email_verified = 1, email_verified_at = ? WHERE id = ?', t, userId);
    return { ok: true };
  });

  return { issue, verify, resendBlock };
}

module.exports = { createOtps, OTP_TTL_MS, MAX_ATTEMPTS };
