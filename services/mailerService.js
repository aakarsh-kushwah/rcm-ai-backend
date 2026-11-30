'use strict';

const SENDER_EMAIL = process.env.LIFELINE_SENDER_EMAIL || 'teamdekho777@gmail.com';

function createTransporter() {
  const user = process.env.SMTP_USER || process.env.MAIL_USER || process.env.GMAIL_USER;
  const pass = process.env.SMTP_PASS || process.env.MAIL_PASS || process.env.GMAIL_APP_PASSWORD;

  if (!user || !pass) {
    return null;
  }

  const nodemailer = require('nodemailer');
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass }
  });
}

async function sendLifelineReadyEmail(toEmail, { buyerId, associateName } = {}) {
  if (!toEmail) {
    return { sent: false, reason: 'missing_email' };
  }

  const transporter = createTransporter();
  if (!transporter) {
    console.warn(`[MAILER NOTICE] SMTP credentials not set; skipped mail to ${toEmail} (ID: ${buyerId})`);
    return { sent: false, reason: 'smtp_not_configured' };
  }

  const displayName = associateName || `Associate #${buyerId}`;

  try {
    await transporter.sendMail({
      from: `"TeamDekho Lifelines" <${SENDER_EMAIL}>`,
      to: toEmail,
      subject: `Your TeamDekho Lifeline Tree is Ready (${buyerId})`,
      html: `
        <div style="font-family:Arial,sans-serif;line-height:1.6;color:#111;">
          <h2>Lifeline Setup Complete</h2>
          <p>Namaste <strong>${displayName}</strong> (Buyer ID: <strong>${buyerId}</strong>),</p>
          <p>Aapka Lifeline network tree aur data ab <strong>READY</strong> ho gaya hai.</p>
          <p>Ab aap login karke apna current month live data, legs summary, new joinings, aur past closed months ki history dekh sakte hain.</p>
          <p style="font-size:12px;color:#666;">TeamDekho Lifelines • ${SENDER_EMAIL}</p>
        </div>
      `
    });
    return { sent: true };
  } catch (err) {
    console.warn('[MAILER WARN]:', err.message);
    return { sent: false, reason: err.message };
  }
}

module.exports = {
  sendLifelineReadyEmail,
  SENDER_EMAIL
};