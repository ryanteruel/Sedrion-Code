const nodemailer = require('nodemailer');

const GMAIL_USER = process.env.SMTP_USER;
const GMAIL_APP_PASSWORD = process.env.SMTP_PASS;

const emailConfigured = Boolean(GMAIL_USER && GMAIL_APP_PASSWORD);

// Brevo (HTTPS email API) is used for account-recovery emails only. Free Render web services
// block outbound SMTP, so recovery codes requested on the Render site go through Brevo over
// HTTPS (port 443). Everything else still uses Gmail SMTP.
const BREVO_API_KEY = process.env.BREVO_API_KEY;
const MAIL_FROM = process.env.MAIL_FROM || GMAIL_USER;
const brevoConfigured = Boolean(BREVO_API_KEY && MAIL_FROM);

function isRecoveryConfigured() {
  return brevoConfigured || emailConfigured;
}

async function sendViaBrevo({ to, subject, html }) {
  const recipients = (Array.isArray(to) ? to : String(to).split(','))
    .map(e => String(e).trim()).filter(Boolean).map(email => ({ email }));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sender: { name: 'Sedrion Muntinlupa', email: MAIL_FROM }, to: recipients, subject, htmlContent: html }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      const err = new Error(`Brevo returned HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
      err.code = 'EBREVO';
      throw err;
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}

// server.js calls mailer.isConfigured() as a function everywhere; exporting a plain boolean
// made every email path (settings page, alerts, forgot password, dispatch) throw a TypeError.
function isConfigured() {
  return emailConfigured;
}

const transporter = emailConfigured
  ? nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: GMAIL_USER,
        pass: GMAIL_APP_PASSWORD.replace(/\s+/g, ''),
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    })
  : null;

async function sendMail({ to, subject, html, fallbackLog }) {
  if (!transporter) {
    console.log('\n[EMAIL PREVIEW — Configure SMTP_USER and SMTP_PASS environment variables]');
    console.log(`To: ${to} | Subject: ${subject}`);
    console.log(`${fallbackLog}\n`);
    return false;
  }

  await transporter.sendMail({
    from: `"Sedrion Muntinlupa" <${GMAIL_USER}>`,
    to,
    subject,
    html,
  });
  return true;
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[char]));

async function sendDispatchEmail({ to, cleanerName, siteName, urgency, mapsLink }) {
  const safeName = escapeHtml(cleanerName);
  const safeSite = escapeHtml(siteName);
  const safeUrgency = escapeHtml(urgency);
  return sendMail({
    to,
    subject: `Sedrion cleanup assignment: ${siteName}`,
    fallbackLog: `Assignment for ${cleanerName}: ${siteName} (${urgency}) — ${mapsLink}`,
    html: `<p>Hello ${safeName},</p>
      <p>You have been assigned to <strong>${safeSite}</strong>.</p>
      <p>Current status: ${safeUrgency}</p>
      <p><a href="${escapeHtml(mapsLink)}">Open site in Google Maps</a></p>`,
  });
}

async function sendAlertEmail({ to, subject, message, mapsLink }) {
  return sendMail({
    to,
    subject,
    fallbackLog: `${message}${mapsLink ? ` — ${mapsLink}` : ''}`,
    html: `<p>${escapeHtml(message)}</p>
      ${mapsLink ? `<p><a href="${escapeHtml(mapsLink)}">Open site in Google Maps</a></p>` : ''}`,
  });
}

// 1. Successfully Joining (Welcome Email)
async function sendWelcomeEmail({ to, firstName, fullName, ntfyTopic }) {
  await sendMail({
    to,
    subject: 'Welcome to Sedrion — Volunteer Registration Complete',
    fallbackLog: `Welcome ${fullName}! Your ntfy topic: ${ntfyTopic}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:20px;border:1px solid #e2e8f0;border-radius:10px;">
        <h2 style="margin:0 0 10px;color:#0f172a;">Welcome to Sedrion, ${firstName}!</h2>
        <p style="color:#334155;line-height:1.5;">
          You have successfully joined the <strong>Sedrion Drainage Monitoring Volunteer Team</strong> in Muntinlupa.
          Your account is now active and ready for site assignments.
        </p>
        ${
          ntfyTopic
            ? `<div style="background:#f1f5f9;padding:12px 14px;border-radius:8px;margin:16px 0;">
                <p style="margin:0 0 6px;font-size:13px;color:#475569;"><strong>Your Personal Mobile Alert Topic (ntfy.sh):</strong></p>
                <code style="font-size:15px;font-weight:bold;color:#0f172a;">${ntfyTopic}</code>
                <p style="margin:8px 0 0;font-size:12px;color:#64748b;">
                  Install the free <strong>ntfy</strong> app on iOS or Android and subscribe to this topic to receive real-time flood &amp; dispatch alerts.
                </p>
              </div>`
            : ''
        }
        <p style="font-size:12px;color:#64748b;margin-top:18px;">— Sedrion Muntinlupa Dispatch</p>
      </div>
    `,
  });
}

// 2. Account Activation Email (6-Digit Code)
async function sendActivationEmail({ to, firstName, code }) {
  await sendMail({
    to,
    subject: `${code} is your Sedrion Account Activation Code`,
    fallbackLog: `Activation Code for ${to}: ${code}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:20px;border:1px solid #e2e8f0;border-radius:10px;">
        <h2 style="margin:0 0 10px;color:#0f172a;">Activate Your Sedrion Account</h2>
        <p style="color:#334155;">Hi ${firstName}, enter this 6-digit code on the Sedrion sign-in page to activate your volunteer account:</p>
        <div style="font-size:32px;font-weight:800;letter-spacing:6px;text-align:center;background:#f1f5f9;padding:16px;border-radius:8px;margin:18px 0;color:#0f172a;">
          ${code}
        </div>
        <p style="font-size:12px;color:#64748b;">If you did not register for Sedrion, you can ignore this email.</p>
      </div>
    `,
  });
}

// 3. Forgot Password / Username Email (6-Digit Sign-In Code)
async function sendForgotPasswordEmail({ to, firstName, username, code }) {
  return (brevoConfigured ? sendViaBrevo : sendMail)({
    to,
    subject: `${code} is your Sedrion Sign-In Code`,
    fallbackLog: `Recovery Code for ${to} (username: ${username || to}): ${code}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:20px;border:1px solid #e2e8f0;border-radius:10px;">
        <h2 style="margin:0 0 10px;color:#0f172a;">Sedrion Account Recovery</h2>
        <p style="color:#334155;">Hi ${escapeHtml(firstName || 'Employee')},</p>
        ${username ? `<p style="color:#334155;">Your username is: <strong>${escapeHtml(username)}</strong> (you can also sign in with your email).</p>` : ''}
        <p style="color:#334155;">Enter this 6-digit code in the Sedrion recovery window to sign back into your account:</p>
        <div style="font-size:32px;font-weight:800;letter-spacing:6px;text-align:center;background:#f1f5f9;padding:16px;border-radius:8px;margin:18px 0;color:#0f172a;">
          ${code}
        </div>
        <p style="font-size:12px;color:#64748b;">This code expires in 10 minutes. Never share it with anyone.</p>
      </div>
    `,
  });
}

module.exports = {
  sendWelcomeEmail,
  sendActivationEmail,
  sendForgotPasswordEmail,
  sendDispatchEmail,
  sendAlertEmail,
  isConfigured,
  isRecoveryConfigured,
};
