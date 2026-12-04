import "dotenv/config";

// Checked before anything else starts (index.js imports this first), so a missing
// variable stops the server with a clear message instead of a MongoDB or auth error later.
const required = ["MONGODB_URI", "MONGODB_DB", "BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "CLIENT_ORIGIN"];

const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing environment variables: ${missing.join(", ")}`);
  console.error("Set them in .env (local) or in your hosting dashboard (production). See .env.example.");
  process.exit(1);
}
