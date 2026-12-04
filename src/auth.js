import "dotenv/config";
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { MongoClient } from "mongodb";

// One MongoDB client shared by the whole server.
export const mongoClient = new MongoClient(process.env.MONGODB_URI);
export const db = mongoClient.db(process.env.MONGODB_DB);

// Better Auth creates and uses these MongoDB collections automatically:
// "user", "session", "account", "verification".
export const auth = betterAuth({
  appName: "Study Agri",
  baseURL: process.env.BETTER_AUTH_URL,
  secret: process.env.BETTER_AUTH_SECRET,
  database: mongodbAdapter(db, { client: mongoClient, transaction: false }),
  trustedOrigins: [process.env.CLIENT_ORIGIN],
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
  },
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    },
  },
});
