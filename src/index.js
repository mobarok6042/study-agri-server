import express from "express";
import { toNodeHandler, fromNodeHeaders } from "better-auth/node";
import { auth, mongoClient } from "./auth.js";
import { farmRouter } from "./farm-routes.js";

const app = express();
const port = Number(process.env.PORT) || 3000;

// Better Auth handles its own request parsing, so mount it before express.json().
// "/api/auth/*splat" (Express 5 syntax) keeps req.url intact for Better Auth's router.
app.all("/api/auth/*splat", toNodeHandler(auth));

// Photos are sent as base64 data URLs, so the body limit is larger than the default.
app.use(express.json({ limit: "10mb" }));

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.use("/api", farmRouter);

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

async function start() {
  await mongoClient.connect();
  await mongoClient.db("admin").command({ ping: 1 });
  console.log("Connected to MongoDB");

  app.listen(port, () => {
    console.log(`Study Agri server running at http://localhost:${port}`);
  });
}

start().catch((err) => {
  console.error("Failed to start server:", err.message);
  process.exit(1);
});
