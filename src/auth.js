import "dotenv/config";
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { MongoClient } from "mongodb";
import { sendPasswordResetEmail } from "./mailer.js";

// One MongoDB client shared by the whole server.
export const mongoClient = new MongoClient(process.env.MONGODB_URI);
// Sign-in data (user, session, account) lives in MONGODB_DB ("user").
export const db = mongoClient.db(process.env.MONGODB_DB);
// Farm data (farms, animals, rations, ingredients, meals) lives in its own database.
export const farmsDb = mongoClient.db(process.env.FARMS_DB || "farms");

// On Vercel the function instance is reused between requests and can be frozen in between,
// so the MongoDB connection may be closed when the next request arrives. Every request
// awaits this first: it connects once, shares one attempt between concurrent requests,
// and reconnects whenever the client is no longer connected.
let connecting = null;
export function ensureMongoConnected() {
  if (mongoClient.topology?.isConnected()) return Promise.resolve();
  if (!connecting) {
    connecting = mongoClient.connect().finally(() => {
      connecting = null;
    });
  }
  return connecting;
}

// Better Auth creates and uses these MongoDB collections automatically:
// "user", "session", "account", "verification".
export const auth = betterAuth({
  appName: "Study Agri",
  baseURL: process.env.BETTER_AUTH_URL,
  secret: process.env.BETTER_AUTH_SECRET,
  database: mongodbAdapter(db, { client: mongoClient, transaction: false }),
  // CLIENT_ORIGIN may list several origins separated by commas (e.g. the custom domain and www).
  trustedOrigins: process.env.CLIENT_ORIGIN.split(",").map((o) => o.trim()).filter(Boolean),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    // Reset links expire after one hour.
    resetPasswordTokenExpiresIn: 3600,
    sendResetPassword: async ({ user, url }) => {
      // Awaited: on Vercel the function can be frozen as soon as the reply is sent, so an email
      // still in flight would never go out. sendPasswordResetEmail never throws.
      await sendPasswordResetEmail({ to: user.email, name: user.name, link: url });
    },
  },
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    },
  },
});
