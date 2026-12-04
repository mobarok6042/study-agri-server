// Smoke test for authentication. Run with the server started (npm run dev) in another terminal:
//   npm run smoke
import "dotenv/config";
import { MongoClient } from "mongodb";

const PORT = Number(process.env.PORT) || 4000;
const BASE = `http://localhost:${PORT}`;
// Better Auth checks the Origin on POST requests; use the trusted frontend origin.
const ORIGIN = process.env.CLIENT_ORIGIN;

const SMOKE_EMAIL = "smoke@example.com";
const SMOKE_PASSWORD = process.env.SMOKE_PASSWORD;
if (!SMOKE_PASSWORD) {
  console.error("Set SMOKE_PASSWORD in .env to the smoke user's password.");
  process.exit(1);
}
const SMOKE_NAME = "Smoke Test";

let failures = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
}

function cookieHeader(res) {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

async function post(path, body, cookie) {
  return fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function get(path, cookie) {
  return fetch(`${BASE}${path}`, {
    headers: cookie ? { Cookie: cookie } : {},
  });
}

async function main() {
  // 0. Server is up
  const health = await get("/api/health").catch(() => null);
  check("server is running", health?.ok === true, `GET /api/health`);
  if (!health?.ok) {
    console.log("Start the server first: npm run dev");
    process.exit(1);
  }

  // 1. Sign up (skipped if the smoke user already exists)
  const signUp = await post("/api/auth/sign-up/email", {
    name: SMOKE_NAME,
    email: SMOKE_EMAIL,
    password: SMOKE_PASSWORD,
  });
  if (signUp.ok) {
    check("sign up creates the smoke user", true, `status ${signUp.status}`);
  } else {
    const body = await signUp.text();
    const exists = /already|exist/i.test(body);
    check("smoke user already exists (ok)", exists, `status ${signUp.status}`);
  }

  // 2. Wrong password is rejected
  const badLogin = await post("/api/auth/sign-in/email", {
    email: SMOKE_EMAIL,
    password: "wrong-password-123",
  });
  check("wrong password is rejected", badLogin.status === 401, `status ${badLogin.status}`);

  // 3. Correct sign-in sets a session cookie
  const login = await post("/api/auth/sign-in/email", {
    email: SMOKE_EMAIL,
    password: SMOKE_PASSWORD,
  });
  const cookie = cookieHeader(login);
  check("correct password signs in", login.ok && cookie.length > 0, `status ${login.status}`);

  // 4. Session lookup returns the smoke user
  const session = await get("/api/auth/get-session", cookie);
  const sessionBody = session.ok ? await session.json() : null;
  check(
    "session belongs to smoke user",
    sessionBody?.user?.email === SMOKE_EMAIL,
    `status ${session.status}`
  );

  // 5. Protected backend route
  const meWith = await get("/api/me", cookie);
  check("/api/me works when signed in", meWith.status === 200, `status ${meWith.status}`);
  const meWithout = await get("/api/me");
  check("/api/me is blocked when signed out", meWithout.status === 401, `status ${meWithout.status}`);

  // 6. Sign out invalidates the session
  const signOut = await post("/api/auth/sign-out", {}, cookie);
  check("sign out succeeds", signOut.ok, `status ${signOut.status}`);
  const meAfter = await get("/api/me", cookie);
  check("old cookie is rejected after sign out", meAfter.status === 401, `status ${meAfter.status}`);

  // 7. The user is stored in MongoDB
  const mongo = new MongoClient(process.env.MONGODB_URI);
  try {
    await mongo.connect();
    const user = await mongo
      .db(process.env.MONGODB_DB)
      .collection("user")
      .findOne({ email: SMOKE_EMAIL });
    check("smoke user is stored in MongoDB", Boolean(user), user ? `id ${user.id ?? user._id}` : "not found");
  } catch (err) {
    check("smoke user is stored in MongoDB", false, err.message);
  } finally {
    await mongo.close();
  }

  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
