// Email sender. Uses any SMTP provider (Brevo, Gmail app password, Resend SMTP,
// your school's mail server...). With no SMTP settings it prints the email to
// the console, which is handy for development but NOT for real students.
const nodemailer = require('nodemailer');

function createMailer(env = process.env) {
  if (!env.SMTP_HOST) {
    return {
      provider: 'console',
      async send({ to, subject, text }) {
        console.log(`[email:mock] to=${to} subject="${subject}"\n${text}\n`);
      },
    };
  }

  const transport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: Number(env.SMTP_PORT) || 587,
    secure: env.SMTP_SECURE === 'true',
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
  });
  const from = env.MAIL_FROM || 'CampusLink <no-reply@localhost>';

  return {
    provider: 'smtp',
    async send({ to, subject, text }) {
      await transport.sendMail({ from, to, subject, text });
    },
  };
}

module.exports = { createMailer };
