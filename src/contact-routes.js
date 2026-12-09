import { Router } from "express";
import { emailConfigured, sendEmail } from "./mailer.js";

// Contact form: POST /api/contact sends the visitor's message to CONTACT_TO_EMAIL.
// The reply goes to the visitor's address, so the owner can answer directly from Gmail.
export const contactRouter = Router();

const TYPE_LABELS = { opinion: "Opinion / Feedback", complaint: "Complaint" };
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const text = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");

contactRouter.post("/contact", async (req, res) => {
  const name = text(req.body?.name, 100);
  const email = text(req.body?.email, 254);
  const message = text(req.body?.message, 5000);
  const typeLabel = TYPE_LABELS[req.body?.type];

  if (!name) return res.status(400).json({ error: "Please enter your name." });
  if (!EMAIL_PATTERN.test(email)) return res.status(400).json({ error: "Please enter a valid email." });
  if (message.length < 10) return res.status(400).json({ error: "Message should be at least 10 characters." });
  if (!typeLabel) return res.status(400).json({ error: "Please choose a message type." });

  const to = process.env.CONTACT_TO_EMAIL;
  if (!to || !emailConfigured()) {
    return res.status(503).json({ error: "The contact form is not set up yet. Please try again later." });
  }

  try {
    await sendEmail({
      to,
      subject: `[${typeLabel}] Message from ${name}`,
      text: `Type: ${typeLabel}\nFrom: ${name} <${email}>\n\n${message}\n`,
      replyTo: email,
    });
    res.json({ ok: true });
  } catch (err) {
    console.error("Contact message failed:", err.message);
    res.status(502).json({ error: "Your message could not be sent. Please try again in a moment." });
  }
});
