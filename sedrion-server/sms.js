const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;
const fromNumber = process.env.TWILIO_FROM_NUMBER;

function isConfigured() {
  return Boolean(accountSid && authToken && fromNumber);
}

async function sendSms(to, message) {
  if (!isConfigured()) {
    throw new Error('SMS is not configured. Set the Twilio environment variables.');
  }

  const credentials = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: to, From: fromNumber, Body: message }),
    }
  );
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(result.message || `Twilio request failed (${response.status}).`);
  }
  return result.sid;
}

module.exports = { isConfigured, sendSms };
