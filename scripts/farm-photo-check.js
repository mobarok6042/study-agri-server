// Checks changing the farm's profile picture (DP) and cover photo. Creates a temporary account and farm, then
// deletes everything it created, including the images on Cloudinary. Run with the server up:
//   node --env-file=.env scripts/farm-photo-check.js
import "dotenv/config";
import { MongoClient } from "mongodb";
import { deletePhoto } from "../src/photo-host.js";

const PORT = Number(process.env.PORT) || 4000;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = process.env.CLIENT_ORIGIN.split(",")[0].trim();
const PASSWORD = "farm-photo-check-1";
const email = `farmphoto-${Date.now()}@example.com`;
// Tiny 1x1 PNG, the same test image the other photo scripts use.
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures += 1;
}

async function call(method, path, cookie, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Origin: ORIGIN, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

const mongo = new MongoClient(process.env.MONGODB_URI);
await mongo.connect();
const farmsDb = mongo.db(process.env.FARMS_DB || "farms");
const userDb = mongo.db(process.env.MONGODB_DB);

let userId = null;
const cloudinaryRefs = [];

try {
  await call("POST", "/api/auth/sign-up/email", null, { name: "Farm Photo Check", email, password: PASSWORD });
  const signIn = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const userDoc = await userDb.collection("user").findOne({ email });
  userId = userDoc?.id ?? String(userDoc?._id);

  const created = await call("POST", "/api/farm", cookie, {
    farmName: "Farm Photo Check",
    ownerName: "FP",
    location: "X",
    description: "X",
  });
  check("temporary farm created", created.status === 201, `status ${created.status}`);

  let r = await call("PUT", "/api/farm/images", cookie, {});
  check("no photo sent is rejected", r.status === 400, `status ${r.status}`);

  r = await call("PUT", "/api/farm/images", cookie, { dpImage: "not-an-image" });
  check("non-image is rejected", r.status === 400, `status ${r.status}`);

  r = await call("PUT", "/api/farm/images", cookie, { dpImage: PNG });
  check("profile picture uploaded", r.status === 200 && Boolean(r.data.farm?.dpImage), `status ${r.status} ${r.data.error ?? ""}`);
  const firstDp = r.data.farm?.dpImage;
  const firstDpRef = r.data.farm?.dpImageDeleteUrl;
  check("profile picture keeps the cover unchanged", r.data.farm?.coverImage == null);

  r = await call("PUT", "/api/farm/images", cookie, { coverImage: PNG });
  check("cover photo uploaded", r.status === 200 && Boolean(r.data.farm?.coverImage), `status ${r.status} ${r.data.error ?? ""}`);
  check("cover photo keeps the profile picture unchanged", r.data.farm?.dpImage === firstDp);

  r = await call("PUT", "/api/farm/images", cookie, { dpImage: PNG });
  check("profile picture replaced", r.status === 200 && r.data.farm?.dpImage && r.data.farm.dpImage !== firstDp);
  check("replaced profile picture has a new delete reference", r.data.farm?.dpImageDeleteUrl !== firstDpRef);

  const second = await call("POST", "/api/farm", cookie, { farmName: "Second", ownerName: "FP", location: "X", description: "X" });
  check("creating a second farm is still refused", second.status === 409, `status ${second.status}`);

  const stored = await farmsDb.collection("farms").findOne({ ownerId: userId });
  for (const ref of [stored?.dpImageDeleteUrl, stored?.coverImageDeleteUrl]) {
    if (ref) cloudinaryRefs.push(ref);
  }
  if (firstDpRef) cloudinaryRefs.push(firstDpRef);
} finally {
  for (const ref of cloudinaryRefs) await deletePhoto(ref).catch(() => {});
  const farm = userId ? await farmsDb.collection("farms").findOne({ ownerId: userId }) : null;
  if (farm) {
    for (const name of (await farmsDb.listCollections().toArray()).map((c) => c.name)) {
      await farmsDb.collection(name).deleteMany({ farmId: farm._id });
    }
    await farmsDb.collection("farms").deleteOne({ _id: farm._id });
  }
  if (userId) {
    await userDb.collection("session").deleteMany({ userId });
    await userDb.collection("account").deleteMany({ userId });
  }
  await userDb.collection("user").deleteMany({ email });
  await mongo.close();
}

console.log(failures === 0 ? "\nAll farm photo checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
