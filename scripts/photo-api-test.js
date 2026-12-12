// Photo gallery check: upload to Cloudinary, list, delete. Needs the server running:
//   node --env-file=.env scripts/photo-api-test.js
import "dotenv/config";
import { MongoClient } from "mongodb";

const BASE = `http://localhost:${Number(process.env.PORT) || 4000}`;
const ORIGIN = process.env.CLIENT_ORIGIN;
let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
};

const signIn = await fetch(`${BASE}/api/auth/sign-in/email`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: ORIGIN },
  body: JSON.stringify({ email: "smoke@example.com", password: process.env.SMOKE_PASSWORD }),
});
const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
check("sign in as smoke user", signIn.ok && cookie.length > 0, `status ${signIn.status}`);

const api = async (method, path, body) => {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

const mongo = new MongoClient(process.env.MONGODB_URI);
await mongo.connect();
const farmsDb = mongo.db(process.env.FARMS_DB || "farms");
const userDoc = await mongo.db(process.env.MONGODB_DB).collection("user").findOne({ email: "smoke@example.com" });
const ownerId = userDoc._id.toString();

if (await farmsDb.collection("farms").findOne({ ownerId })) {
  console.log("The smoke user already has a farm, so this test will not touch it. Stopping.");
  await mongo.close();
  process.exit(1);
}

// The gallery lives under a farm, so create a temporary one first.
let r = await api("POST", "/farm", {
  farmName: "Photo Test Farm",
  ownerName: "Smoke Test",
  location: "Dhaka",
  description: "Temporary farm for the photo test",
});
check("create temporary farm", r.status === 201, `status ${r.status}`);

// A valid 1x1 PNG.
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
r = await api("POST", "/photos", { image: png });
check("upload photo to Cloudinary", r.status === 201, r.status === 201 ? "" : r.data.error);
const photoId = r.data.photo?._id;
check("photo has a Cloudinary link", /^https:\/\//.test(r.data.photo?.url ?? ""), r.data.photo?.url?.slice(0, 40));

r = await api("GET", "/photos");
check("gallery lists the photo", r.data.photos?.some((p) => p._id === photoId), `count ${r.data.photos?.length}`);

r = await api("POST", "/photos", { image: "not-an-image" });
check("non-image rejected", r.status === 400);

r = await api("DELETE", `/photos/${photoId}`);
check("delete photo", r.status === 200, `status ${r.status}`);
r = await api("GET", "/photos");
check("deleted photo gone from gallery", !r.data.photos?.some((p) => p._id === photoId));

// Clean up the temporary farm (and any photos left in it).
const testFarm = await farmsDb.collection("farms").findOne({ ownerId });
if (testFarm) {
  await farmsDb.collection("photos").deleteMany({ farmId: testFarm._id });
  await farmsDb.collection("farms").deleteOne({ _id: testFarm._id });
}
await mongo.close();

console.log(failures === 0 ? "\nAll photo checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
