// Sends email through Brevo's transactional API. Used for password reset links and contact form messages.
// Required: BREVO_API_KEY and BREVO_SENDER_EMAIL (a sender address verified in Brevo).
// Optional: BREVO_SENDER_NAME (defaults to "Study Agri").
const BREVO_URL = "https://api.brevo.com/v3/smtp/email";

export function emailConfigured() {
  return Boolean(process.env.BREVO_API_KEY && process.env.BREVO_SENDER_EMAIL);
}

// Sends one plain-text email. Throws if Brevo does not accept it.
export async function sendEmail({ to, toName, subject, text, replyTo }) {
  if (!emailConfigured()) {
    throw new Error("Email is not configured: BREVO_API_KEY and BREVO_SENDER_EMAIL are required");
  }
  const res = await fetch(BREVO_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "api-key": process.env.BREVO_API_KEY,
    },
    body: JSON.stringify({
      sender: { name: process.env.BREVO_SENDER_NAME || "Study Agri", email: process.env.BREVO_SENDER_EMAIL },
      to: [{ email: to, name: toName || to }],
      subject,
      textContent: text,
      ...(replyTo ? { replyTo: { email: replyTo } } : {}),
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Brevo responded ${res.status}: ${detail.slice(0, 200)}`);
  }
}

// Password reset email. Errors are logged, not thrown, so the reset request reply never depends on delivery.
export async function sendPasswordResetEmail({ to, name, link }) {
  // Never log the link in production: anyone who can read the logs could reset the password.
  if (!emailConfigured()) {
    console.error("Password reset email not sent: BREVO_API_KEY or BREVO_SENDER_EMAIL is not set.");
    if (process.env.NODE_ENV !== "production") console.log(`Reset link for ${to} (development only): ${link}`);
    return;
  }
  try {
    await sendEmail({
      to,
      toName: name,
      subject: "Reset your Study Agri password",
      text:
        `Hello ${name || "there"},\n\n` +
        "We received a request to reset your Study Agri password. Open this link to choose a new one:\n\n" +
        `${link}\n\n` +
        "The link expires in one hour. If you did not ask for this, you can ignore this email.",
    });
  } catch (err) {
    console.error("Password reset email failed:", err.message);
  }
}
