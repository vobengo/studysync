const express = require('express');
const bcrypt = require('bcryptjs');
const { normalizePhone } = require('../util');

const WINDOW_MS = 15 * 60 * 1000;

module.exports = (ctx) => {
  const {
    db, h, bad, str, config, domains, mailer, baseUrl,
    authLimiter, getUserRow, userView, issueToken,
    createToken, consumeToken, recentToken, sendOtpEmail, otps,
  } = ctx;
  const router = express.Router();

  // Wrong-password counter per account, so one account can't be brute-forced
  // even from many IP addresses. In memory: resets if the server restarts.
  const failures = new Map();
  const isLocked = (email) => {
    const f = failures.get(email);
    if (!f) return false;
    if (Date.now() - f.first > WINDOW_MS) { failures.delete(email); return false; }
    return f.count >= config.loginFailures;
  };
  const recordFailure = (email) => {
    const f = failures.get(email);
    if (!f || Date.now() - f.first > WINDOW_MS) failures.set(email, { count: 1, first: Date.now() });
    else f.count++;
    if (failures.size > 5000) {
      for (const [k, v] of failures) if (Date.now() - v.first > WINDOW_MS) failures.delete(k);
    }
  };

  router.post('/register', authLimiter, h(async (req, res) => {
    const b = req.body || {};
    const name = str(b.name, 80);
    const email = str(b.email, 120).toLowerCase();
    if (name.length < 2) return bad(res, 'Please enter your full name');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad(res, 'Enter a valid email address');

    if (domains.length) {
      const domain = email.split('@')[1];
      if (!domains.some((d) => domain === d || domain.endsWith('.' + d)))
        return bad(res, `Please use your school email address (${domains.map((d) => '@' + d).join(' or ')})`);
    }
    if (typeof b.password !== 'string' || b.password.length < 8)
      return bad(res, 'Password must be at least 8 characters');

    let phone = null;
    if (b.phone) {
      phone = normalizePhone(b.phone);
      if (!phone) return bad(res, 'Enter a valid phone number, e.g. 0241234567');
    }
    if (b.accept_terms !== true) return bad(res, 'Please accept the privacy notice and terms to continue');

    if (await db.get('SELECT 1 FROM users WHERE email = ?', email))
      return bad(res, 'That email is already registered', 409);

    const hash = await bcrypt.hash(b.password, 10);
    let info;
    try {
      info = await db.run(
        `INSERT INTO users (name, email, phone, password_hash, course, level, consented_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        name, email, phone, hash, str(b.course, 80) || null, str(b.level, 20) || null, new Date().toISOString()
      );
    } catch (err) {
      if (err.code === '23505' || /duplicate key|unique/i.test(err.message)) // two sign-ups with the same email at once
        return bad(res, 'That email is already registered', 409);
      throw err;
    }

    // No session yet: the account stays locked until the emailed code is entered.
    const row = await getUserRow(info.lastInsertRowid);
    await sendOtpEmail(row);
    res.status(201).json({ needs_verification: true, email: row.email });
  }));

  router.post('/login', authLimiter, h(async (req, res) => {
    const email = str(req.body?.email, 120).toLowerCase();
    if (isLocked(email))
      return bad(res, 'Too many wrong passwords for this account. Please wait 15 minutes, or reset your password.', 429);

    const full = await db.get('SELECT id, password_hash FROM users WHERE email = ?', email);
    const ok = full && (await bcrypt.compare(String(req.body?.password ?? ''), full.password_hash));
    if (!ok) {
      recordFailure(email);
      return bad(res, 'Incorrect email or password', 401);
    }
    failures.delete(email);

    const row = await getUserRow(full.id);
    if (row.banned) return bad(res, 'This account has been suspended. Contact the CampusLink team.', 403);
    // Right password, but the email is not confirmed yet: no cookie, send them to the code step.
    if (!row.email_verified)
      return bad(res, 'Please verify your email first. Enter the code we sent you, or ask for a new one.', 403, {
        code: 'email_unverified',
        email: row.email,
      });
    issueToken(res, row);
    res.json({ user: userView(row) });
  }));

  router.post('/logout', (req, res) => {
    res.clearCookie('token');
    res.json({ ok: true });
  });

  // ----- email OTP verification -----
  const INVALID = 'That code is not valid. Check it, or ask for a new one.';

  router.post('/verify-otp', authLimiter, h(async (req, res) => {
    const email = str(req.body?.email, 120).toLowerCase();
    const code = String(req.body?.otp ?? '').trim();
    if (!/^\d{6}$/.test(code)) return bad(res, 'Enter the 6-digit code from your email');

    const user = await db.get('SELECT id, email_verified, banned FROM users WHERE email = ?', email);
    if (!user || user.banned) return bad(res, INVALID);
    if (user.email_verified) return res.json({ ok: true });

    const r = await otps.verify(user.id, code);
    if (r.ok) return res.json({ ok: true });
    if (r.reason === 'locked')
      return bad(res, 'Too many wrong attempts. Ask for a new code.', 429, { code: 'otp_locked' });
    if (r.reason === 'expired')
      return bad(res, 'This code has expired or was already used. Ask for a new one.', 400, { code: 'otp_expired' });
    return bad(res, `That code is not correct. ${r.attemptsLeft} ${r.attemptsLeft === 1 ? 'try' : 'tries'} left.`, 400, {
      code: 'otp_wrong',
    });
  }));

  router.post('/resend-otp', authLimiter, h(async (req, res) => {
    const email = str(req.body?.email, 120).toLowerCase();
    const user = await db.get('SELECT id, name, email, email_verified, banned FROM users WHERE email = ?', email);
    // Same answer whether or not the address has an account, or is already verified.
    if (user && !user.email_verified && !user.banned) {
      const block = await otps.resendBlock(user.id);
      if (block) return bad(res, block, 429);
      await sendOtpEmail(user);
    }
    res.json({ ok: true });
  }));

  // ----- password reset -----
  // Always answers the same way so nobody can use it to find out who has an account.
  router.post('/forgot-password', authLimiter, h(async (req, res) => {
    const email = str(req.body?.email, 120).toLowerCase();
    const row = await db.get('SELECT id, name, email, banned FROM users WHERE email = ?', email);
    if (row && !row.banned && !(await recentToken(row.id, 'reset', 60000))) {
      const token = await createToken(row.id, 'reset', 60 * 60 * 1000);
      try {
        await mailer.send({
          to: row.email,
          subject: 'Reset your CampusLink password',
          text:
            `Hi ${row.name},\n\nUse this link to choose a new password:\n${baseUrl}/#reset=${token}\n\n` +
            `It works for 1 hour. If you did not ask for this, ignore this email: your password has not changed.\n`,
        });
      } catch (err) {
        console.error('reset email failed:', err.message);
      }
    }
    res.json({ ok: true });
  }));

  router.post('/reset-password', authLimiter, h(async (req, res) => {
    const { token, password } = req.body || {};
    if (typeof password !== 'string' || password.length < 8)
      return bad(res, 'Password must be at least 8 characters');
    const uid = await consumeToken(token, 'reset');
    if (!uid) return bad(res, 'This reset link is invalid or has expired. Please request a new one.');

    const hash = await bcrypt.hash(password, 10);
    // Bumping token_version signs the account out everywhere. Clicking the link
    // also proves the person controls the email, so it counts as verification.
    await db.run(
      'UPDATE users SET password_hash = ?, token_version = token_version + 1, email_verified = 1 WHERE id = ?',
      hash, uid
    );
    res.json({ ok: true });
  }));

  return router;
};
