// Sends transactional email (password reset) through EmailJS, the same service the contact form uses.
// The reset template needs: To Email = {{to_email}}, Subject = {{subject}}, body uses {{to_name}} and {{reset_link}}.
const EMAILJS_URL = "https://api.emailjs.com/api/v1.0/email/send";

export async function sendPasswordResetEmail({ to, name, link }) {
  const templateId = process.env.EMAILJS_RESET_TEMPLATE_ID;
  const serviceId = process.env.EMAILJS_SERVICE_ID || "service_860ybzq";
  const publicKey = process.env.EMAILJS_PUBLIC_KEY || "WPWFKNXHUDpN0Khhg";

  // Never log the link in production: anyone who can read the logs could reset the password.
  if (!templateId) {
    console.error("Password reset email not sent: EMAILJS_RESET_TEMPLATE_ID is not set.");
    if (process.env.NODE_ENV !== "production") console.log(`Reset link for ${to} (development only): ${link}`);
    return;
  }

  try {
    const res = await fetch(EMAILJS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: process.env.CLIENT_ORIGIN || "",
      },
      body: JSON.stringify({
        service_id: serviceId,
        template_id: templateId,
        user_id: publicKey,
        template_params: {
          to_email: to,
          to_name: name || "there",
          subject: "Reset your Study Agri password",
          reset_link: link,
        },
      }),
    });
    if (!res.ok) {
      console.error(`Password reset email failed: EmailJS responded ${res.status}`);
    }
  } catch (err) {
    console.error("Password reset email failed:", err.message);
  }
}
