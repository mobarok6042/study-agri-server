// Checks public and private farm photos. Creates two temporary farms, uploads photos to Cloudinary, checks who
// can see and delete them, then removes everything it created. Run with the server up:
//   node --env-file=.env scripts/gallery-visibility-check.js
import "dotenv/config";
import { MongoClient } from "mongodb";
import { deletePhoto } from "../src/photo-host.js";

const PORT = Number(process.env.PORT) || 4000;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = process.env.CLIENT_ORIGIN.split(",")[0].trim();
const PASSWORD = "gallery-check-1";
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

const people = [];
const uploadedRefs = [];

async function makePerson(tag) {
  const email = `gallery-${tag}-${Date.now()}@example.com`;
  await call("POST", "/api/auth/sign-up/email", null, { name: `Gallery ${tag}`, email, password: PASSWORD });
  const signIn = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const doc = await userDb.collection("user").findOne({ email });
  const person = { tag, email, cookie, userId: doc?.id ?? String(doc?._id) };
  people.push(person);
  const made = await call("POST", "/api/farm", cookie, { farmName: `Gallery ${tag} Farm`, ownerName: tag, location: "X", description: "X" });
  if (made.status !== 201) throw new Error(`could not create farm for ${tag}: ${made.status}`);
  return person;
}

try {
  const owner = await makePerson("owner");
  const visitor = await makePerson("visitor");

  let r = await call("POST", "/api/photos", owner.cookie, { image: PNG, visibility: "private" });
  const privateId = r.data.photo?._id;
  check("private photo uploaded", r.status === 201 && r.data.photo?.visibility === "private", `status ${r.status}`);
  if (r.data.photo?.deleteUrl) uploadedRefs.push(r.data.photo.deleteUrl);

  r = await call("POST", "/api/photos", owner.cookie, { image: PNG, visibility: "public" });
  const publicId = r.data.photo?._id;
  check("public photo uploaded", r.status === 201 && r.data.photo?.visibility === "public", `status ${r.status}`);
  if (r.data.photo?.deleteUrl) uploadedRefs.push(r.data.photo.deleteUrl);

  r = await call("POST", "/api/photos", owner.cookie, { image: PNG });
  check("photo without a choice is private", r.status === 201 && r.data.photo?.visibility === "private");
  if (r.data.photo?.deleteUrl) uploadedRefs.push(r.data.photo.deleteUrl);

  r = await call("POST", "/api/photos", owner.cookie, { image: PNG, visibility: "friends" });
  check("unknown visibility is rejected", r.status === 400, `status ${r.status}`);

  r = await call("GET", "/api/photos", owner.cookie);
  check("owner sees both private and public in their gallery", r.data.photos?.length === 3);

  r = await call("GET", "/api/community/photos", visitor.cookie);
  const community = r.data.photos ?? [];
  check("signed-in visitor sees the public photo", community.some((p) => p._id === publicId), `count ${community.length}`);
  check("visitor does not see the private photo", !community.some((p) => p._id === privateId));
  check(
    "community photos do not expose delete references",
    community.every((p) => !("deleteUrl" in p)),
  );
  const shown = community.find((p) => p._id === publicId);
  check("community photo names the farm", shown?.farmName === `Gallery owner Farm`, shown?.farmName);
  check("visitor's photo is not marked as theirs", shown?.mine === false);

  r = await call("GET", "/api/community/photos", null);
  check("community photos need sign-in", r.status === 401, `status ${r.status}`);

  r = await call("DELETE", `/api/photos/${publicId}`, visitor.cookie);
  check("visitor cannot delete the owner's public photo", r.status === 404, `status ${r.status}`);

  r = await call("GET", "/api/community/photos", owner.cookie);
  const own = (r.data.photos ?? []).find((p) => p._id === publicId);
  check("owner's own public photo is marked as theirs", own?.mine === true);
} catch (err) {
  failures += 1;
  console.log(`FAIL  unexpected error: ${err.message}`);
} finally {
  for (const ref of uploadedRefs) await deletePhoto(ref).catch(() => {});
  for (const person of people) {
    const farm = await farmsDb.collection("farms").findOne({ ownerId: person.userId });
    if (farm) {
      for (const name of (await farmsDb.listCollections().toArray()).map((c) => c.name)) {
        await farmsDb.collection(name).deleteMany({ farmId: farm._id });
      }
      await farmsDb.collection("farms").deleteOne({ _id: farm._id });
    }
    await userDb.collection("session").deleteMany({ userId: person.userId });
    await userDb.collection("account").deleteMany({ userId: person.userId });
    await userDb.collection("user").deleteMany({ email: person.email });
  }
  await mongo.close();
}

console.log(failures === 0 ? "\nAll gallery visibility checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
