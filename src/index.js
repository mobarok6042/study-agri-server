import "./env.js"; // must stay first: checks required environment variables before auth.js reads them
import express from "express";
import { toNodeHandler, fromNodeHeaders } from "better-auth/node";
import { auth, mongoClient, ensureMongoConnected } from "./auth.js";
import { farmRouter } from "./farm-routes.js";
import { contactRouter } from "./contact-routes.js";

const app = express();
const port = Number(process.env.PORT) || 3000;

// Behind a hosting proxy (Render, Railway, etc.) the real client IP and protocol come in
// X-Forwarded-* headers. Trusting the first hop lets Better Auth see HTTPS correctly.
app.set("trust proxy", 1);

// Make sure MongoDB is connected before any route (auth included) touches it.
app.use(async (req, res, next) => {
  if (req.path === "/api/health") return next();
  try {
    await ensureMongoConnected();
    next();
  } catch (err) {
    console.error("MongoDB connection failed:", err.message);
    res.status(503).json({ error: "Database is unavailable, please try again" });
  }
});

// Better Auth handles its own request parsing, so mount it before express.json().
// "/api/auth/*splat" (Express 5 syntax) keeps req.url intact for Better Auth's router.
app.all("/api/auth/*splat", toNodeHandler(auth));

// Photos are sent as base64 data URLs, so the body limit is larger than the default.
app.use(express.json({ limit: "10mb" }));

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.use("/api", farmRouter);
app.use("/api", contactRouter);

// Example protected route: returns the signed-in user's stored record.
app.get("/api/me", async (req, res) => {
  const session = await auth.api.getSession({
    headers: fromNodeHeaders(req.headers),
  });
  if (!session) {
    return res.status(401).json({ error: "Not signed in" });
  }
  const { id, name, email, image, createdAt } = session.user;
  res.json({ user: { id, name, email, image, createdAt } });
});

// Last middleware: every API error gets a JSON body, and oversized photo uploads get a clear message.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.type === "entity.too.large") {
    return res.status(413).json({ error: "Upload is too large" });
  }
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Request body is not valid JSON" });
  }
  console.error("Unhandled error:", err);
  res.status(err.status || 500).json({ error: "Something went wrong on the server" });
});

async function start() {
  await mongoClient.connect();
  await mongoClient.db("admin").command({ ping: 1 });
  console.log("Connected to MongoDB");

  app.listen(port, () => {
    console.log(`Study Agri server listening on port ${port} (${process.env.NODE_ENV || "development"})`);
  });
}

// On Vercel the app runs as a serverless function: Vercel calls the exported app and the
// MongoDB driver connects on the first query, so only start a listener when running locally.
if (!process.env.VERCEL) {
  start().catch((err) => {
    console.error("Failed to start server:", err.message);
    process.exit(1);
  });
}

export default app;
