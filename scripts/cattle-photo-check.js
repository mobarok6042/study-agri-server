// Checks the before and after photo of one cattle. Creates a temporary account, farm and cow, replaces the
// cow's photo twice, and deletes everything it created (including the images on Cloudinary). Run with the server up:
//   node --env-file=.env scripts/cattle-photo-check.js
import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";
import { deletePhoto } from "../src/photo-host.js";

const PORT = Number(process.env.PORT) || 4000;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = process.env.CLIENT_ORIGIN.split(",")[0].trim();
const PASSWORD = "photo-check-1";
const email = `photocheck-${Date.now()}@example.com`;
// Tiny 1x1 PNG, the same test image the photo gallery script uses.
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
const photoDeleteRefs = [];

try {
  await call("POST", "/api/auth/sign-up/email", null, { name: "Photo Check", email, password: PASSWORD });
  const signIn = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const userDoc = await userDb.collection("user").findOne({ email });
  userId = userDoc?.id ?? String(userDoc?._id);

  await call("POST", "/api/farm", cookie, { farmName: "Photo Check Farm", ownerName: "PC", location: "X", description: "X" });
  const r = await call("POST", "/api/animals", cookie, {
    type: "cow",
    breed: "Jersey",
    buyingPrice: "1000",
    buyingDate: new Date().toISOString().slice(0, 10),
    weight: "100",
    age: "24",
    notes: "",
  });
  const cow = r.data.animal?._id;
  check("temporary cow added", r.status === 201 && Boolean(cow), `status ${r.status}`);

  // First photo: nothing to compare with yet.
  let p = await call("PUT", `/api/animals/${cow}/photo`, cookie, { photo: PNG });
  check("first photo uploaded", p.status === 200, `status ${p.status}`);
  let animal = (await call("GET", `/api/animals/${cow}`, cookie)).data.animal;
  check("first photo has no before photo yet", !animal.previousPhoto?.url);

  // Second photo: the first one becomes the before photo.
  const firstUrl = animal.photo;
  p = await call("PUT", `/api/animals/${cow}/photo`, cookie, { photo: PNG });
  animal = (await call("GET", `/api/animals/${cow}`, cookie)).data.animal;
  check("replacing the photo keeps the old one as before", animal.previousPhoto?.url === firstUrl, animal.previousPhoto?.url ?? "none");
  check("current photo is the new one", animal.photo && animal.photo !== firstUrl);
  check("before photo records when it was replaced", Boolean(animal.previousPhoto?.replacedAt));

  // Third photo: the second becomes the before photo; only one before photo is kept.
  const secondUrl = animal.photo;
  p = await call("PUT", `/api/animals/${cow}/photo`, cookie, { photo: PNG });
  animal = (await call("GET", `/api/animals/${cow}`, cookie)).data.animal;
  check("before photo moves on to the latest replaced one", animal.previousPhoto?.url === secondUrl);

  // Removing the current photo leaves the before photo in place.
  p = await call("DELETE", `/api/animals/${cow}/photo`, cookie);
  animal = (await call("GET", `/api/animals/${cow}`, cookie)).data.animal;
  check("removing the current photo clears it", animal.photo === null);
  check("removing the current photo keeps the before photo", animal.previousPhoto?.url === secondUrl);

  // Collect photo delete references for everything uploaded, so cleanup can remove the images.
  const docs = await farmsDb.collection("animals").find({ _id: new ObjectId(cow) }).toArray();
  for (const d of docs) {
    if (d.photoDeleteUrl) photoDeleteRefs.push(d.photoDeleteUrl);
    if (d.previousPhoto?.deleteUrl) photoDeleteRefs.push(d.previousPhoto.deleteUrl);
  }
} finally {
  for (const ref of photoDeleteRefs) await deletePhoto(ref);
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

console.log(failures === 0 ? "\nAll cattle photo checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
