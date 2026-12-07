// SMS notifier. The external service is Africa's Talking (works with its free
// sandbox). Without credentials it falls back to a console "mock" so the app
// runs anywhere, including on a laptop with no keys.

function createNotifier(env = process.env) {
  const username = env.AT_USERNAME;
  const apiKey = env.AT_API_KEY;

  if (!username || !apiKey) {
    return {
      provider: 'console',
      async send({ to, message }) {
        console.log(`[sms:mock] to=${to} message="${message}"`);
        return { provider: 'console' };
      },
    };
  }

  const base =
    username === 'sandbox'
      ? 'https://api.sandbox.africastalking.com'
      : 'https://api.africastalking.com';

  return {
    provider: 'africastalking',
    async send({ to, message }) {
      const res = await fetch(`${base}/version1/messaging`, {
        method: 'POST',
        headers: {
          apiKey,
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ username, to, message }),
      });
      if (!res.ok) throw new Error(`SMS provider responded ${res.status}`);
      return { provider: 'africastalking' };
    },
  };
}

module.exports = { createNotifier };
