// Checks the forgot password flow end to end. Creates a temporary account, requests a reset, follows the
// link the way the browser does, sets a new password, and deletes everything it created. Run with the server up:
//   node --env-file=.env scripts/password-reset-check.js
import "dotenv/config";
import { MongoClient } from "mongodb";

const PORT = Number(process.env.PORT) || 4000;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = process.env.CLIENT_ORIGIN.split(",")[0].trim();
const OLD_PASSWORD = "reset-check-old-1";
const NEW_PASSWORD = "reset-check-new-2";
const email = `resetcheck-${Date.now()}@example.com`;
const RESET_PREFIX = "reset-password:";

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures += 1;
}

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})), headers: res.headers };
}

const mongo = new MongoClient(process.env.MONGODB_URI);
await mongo.connect();
const userDb = mongo.db(process.env.MONGODB_DB);
const users = userDb.collection("user");
const verifications = userDb.collection("verification");

let userId = null;

try {
  const signUp = await post("/api/auth/sign-up/email", { name: "Reset Check", email, password: OLD_PASSWORD });
  check("temporary account created", signUp.status === 200, `status ${signUp.status}`);

  const userDoc = await users.findOne({ email });
  userId = userDoc?.id ?? String(userDoc?._id);

  // Known and unknown emails get the same reply, so the form cannot be used to find accounts.
  const known = await post("/api/auth/request-password-reset", { email, redirectTo: `${ORIGIN}/reset-password` });
  const unknown = await post("/api/auth/request-password-reset", {
    email: `nobody-${Date.now()}@example.com`,
    redirectTo: `${ORIGIN}/reset-password`,
  });
  check("reset request accepted for an existing account", known.status === 200, `status ${known.status}`);
  check(
    "reset request reply is the same for an unknown account",
    unknown.status === known.status && JSON.stringify(unknown.data) === JSON.stringify(known.data),
  );

  // The token lives only in the verification collection (the email would carry it).
  const rows = await verifications.find({ identifier: { $regex: `^${RESET_PREFIX}` } }).toArray();
  const row = rows.find((r) => r.value === userId);
  const token = row ? row.identifier.slice(RESET_PREFIX.length) : null;
  check("reset token stored for the account", Boolean(token));

  // The email link goes to the server, which redirects the browser to the client with ?token=.
  let redirect = null;
  if (token) {
    const link = await fetch(
      `${BASE}/api/auth/reset-password/${token}?callbackURL=${encodeURIComponent(`${ORIGIN}/reset-password`)}`,
      { headers: { Origin: ORIGIN }, redirect: "manual" },
    );
    redirect = link.headers.get("location");
  }
  check(
    "link redirects to the client reset page with the token",
    Boolean(redirect) && redirect.startsWith(`${ORIGIN}/reset-password?token=`),
    redirect ?? "no redirect",
  );

  const resetToken = redirect ? new URL(redirect).searchParams.get("token") : null;

  const reset = await post("/api/auth/reset-password", { newPassword: NEW_PASSWORD, token: resetToken });
  check("password reset with the token", reset.status === 200, `status ${reset.status}`);

  const oldSignIn = await post("/api/auth/sign-in/email", { email, password: OLD_PASSWORD });
  check("old password no longer signs in", oldSignIn.status !== 200, `status ${oldSignIn.status}`);

  const newSignIn = await post("/api/auth/sign-in/email", { email, password: NEW_PASSWORD });
  check("new password signs in", newSignIn.status === 200, `status ${newSignIn.status}`);

  const reuse = await post("/api/auth/reset-password", { newPassword: "reset-check-third-3", token: resetToken });
  check("a used reset link cannot be used again", reuse.status !== 200, `status ${reuse.status}`);

  const bogus = await fetch(
    `${BASE}/api/auth/reset-password/not-a-real-token?callbackURL=${encodeURIComponent(`${ORIGIN}/reset-password`)}`,
    { headers: { Origin: ORIGIN }, redirect: "manual" },
  );
  const bogusLocation = bogus.headers.get("location") ?? "";
  check("invalid link is sent to the client with INVALID_TOKEN", bogusLocation.includes("error=INVALID_TOKEN"), bogusLocation);
} finally {
  if (userId) {
    await verifications.deleteMany({ value: userId });
    await userDb.collection("session").deleteMany({ userId });
    await userDb.collection("account").deleteMany({ userId });
    await users.deleteMany({ email });
  }
  await mongo.close();
}

console.log(failures === 0 ? "\nAll password reset checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
