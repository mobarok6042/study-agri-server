// Checks that one user cannot read or change another user's farm data.
// Creates two temporary accounts, lets user B try every cross-user action against user A's records,
// then deletes both accounts and all their data. Run with the server up:
//   node --env-file=.env scripts/isolation-test.js
import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";

const PORT = Number(process.env.PORT) || 4000;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = process.env.CLIENT_ORIGIN;
const PASSWORD = "isolation-test-pass-1";
const stamp = Date.now();
const emails = { a: `isolation-a-${stamp}@example.com`, b: `isolation-b-${stamp}@example.com` };

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures += 1;
}

async function call(method, path, { cookie, body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Origin: ORIGIN,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// Signs up (or signs in) and returns the session cookie header.
async function signIn(email, name) {
  await call("POST", "/api/auth/sign-up/email", { body: { name, email, password: PASSWORD } });
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const cookies = res.headers.getSetCookie().map((c) => c.split(";")[0]);
  return cookies.join("; ");
}

const day = new Date();
const buyingDate = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
const tinyPhoto = "data:image/png;base64,iVBORw0KGgo=";

const mongo = new MongoClient(process.env.MONGODB_URI);
await mongo.connect();
const farmsDb = mongo.db(process.env.FARMS_DB || "farms");
const userDb = mongo.db(process.env.MONGODB_DB);

try {
  // ---- Set up user A's farm and records ----
  const cookieA = await signIn(emails.a, "Isolation A");
  const cookieB = await signIn(emails.b, "Isolation B");
  check("both test users signed in", Boolean(cookieA) && Boolean(cookieB));

  let r = await call("POST", "/api/farm", {
    cookie: cookieA,
    body: { farmName: "A Farm", ownerName: "A", location: "Somewhere", description: "A" },
  });
  check("user A creates a farm", r.status === 201, `status ${r.status}`);

  r = await call("POST", "/api/animals", {
    cookie: cookieA,
    body: { type: "cow", breed: "Jersey", buyingPrice: "45000", buyingDate, weight: "310", age: "24", notes: "" },
  });
  const animalA = r.data.animal?._id;
  check("user A adds a cow", r.status === 201 && Boolean(animalA), `status ${r.status}`);

  r = await call("PUT", "/api/ingredients", {
    cookie: cookieA,
    body: { name: "Isolation grass", pricePerKg: 7, date: buyingDate, category: "fodder" },
  });
  check("user A saves an ingredient price", r.status === 200, `status ${r.status}`);

  // Gallery photo and a concentrated feed for A, inserted directly (photo upload needs Cloudinary).
  const farmA = (await call("GET", "/api/farm", { cookie: cookieA })).data.farm;
  const photoA = await farmsDb.collection("photos").insertOne({
    farmId: new ObjectId(farmA._id),
    url: "https://example.com/isolation.png",
    deleteUrl: "",
    createdAt: new Date(),
  });
  const mealA = await farmsDb.collection("meals").insertOne({
    farmId: new ObjectId(farmA._id),
    type: "cow",
    name: "Isolation mix",
    items: [],
    createdAt: new Date(),
  });

  // ---- User B has a farm of their own ----
  r = await call("POST", "/api/farm", {
    cookie: cookieB,
    body: { farmName: "B Farm", ownerName: "B", location: "Elsewhere", description: "B" },
  });
  check("user B creates their own farm", r.status === 201, `status ${r.status}`);

  // ---- User B tries to reach user A's records ----
  const animalPath = `/api/animals/${animalA}`;
  r = await call("GET", animalPath, { cookie: cookieB });
  check("B cannot open A's cattle detail", r.status === 404, `status ${r.status}`);

  r = await call("GET", `/api/rations?animalId=${animalA}`, { cookie: cookieB });
  check("B cannot read A's ration", r.status === 404, `status ${r.status}`);

  r = await call("PUT", "/api/rations", {
    cookie: cookieB,
    body: { animalId: animalA, items: [{ kind: "ingredient", ingredient: "Isolation grass", kgPer100kg: 1 }] },
  });
  check("B cannot change A's ration", r.status === 404, `status ${r.status}`);

  r = await call("POST", `/api/animals/${animalA}/weights`, { cookie: cookieB, body: { weight: 1, date: buyingDate } });
  check("B cannot add a weight to A's cattle", r.status === 404, `status ${r.status}`);

  r = await call("POST", `/api/animals/${animalA}/sell`, { cookie: cookieB, body: { price: 1 } });
  check("B cannot sell A's cattle", r.status === 404, `status ${r.status}`);

  r = await call("PUT", `/api/animals/${animalA}/photo`, { cookie: cookieB, body: { photo: tinyPhoto } });
  check("B cannot change A's cattle photo", r.status === 404, `status ${r.status}`);

  r = await call("DELETE", `/api/animals/${animalA}/photo`, { cookie: cookieB });
  check("B cannot remove A's cattle photo", r.status === 404, `status ${r.status}`);

  r = await call("GET", "/api/animals?type=cow", { cookie: cookieB });
  check("B's cattle list does not include A's cattle", !r.data.animals?.some((a) => a._id === animalA));

  r = await call("GET", "/api/ingredients", { cookie: cookieB });
  check("B's ingredient list does not include A's ingredient", !r.data.ingredients?.some((i) => i.name === "Isolation grass"));

  r = await call("GET", "/api/ingredients/history?name=Isolation%20grass", { cookie: cookieB });
  check("B cannot read A's price history", (r.data.entries ?? []).length === 0, `entries ${r.data.entries?.length}`);

  // Saving B's own ingredient with the same name must not change A's price.
  r = await call("PUT", "/api/ingredients", {
    cookie: cookieB,
    body: { name: "Isolation grass", pricePerKg: 99, date: buyingDate, category: "fodder" },
  });
  check("B can save a same-named ingredient in B's own farm", r.status === 200, `status ${r.status}`);

  r = await call("GET", "/api/ingredients", { cookie: cookieA });
  const aGrass = r.data.ingredients?.find((i) => i.name === "Isolation grass");
  check("A's ingredient price is unchanged by B", aGrass?.pricePerKg === 7, `price ${aGrass?.pricePerKg}`);

  r = await call("DELETE", `/api/meals/${mealA.insertedId}`, { cookie: cookieB });
  check("B cannot delete A's concentrated feed", r.status === 404, `status ${r.status}`);
  const mealStillThere = await farmsDb.collection("meals").findOne({ _id: mealA.insertedId });
  check("A's concentrated feed is untouched by B", Boolean(mealStillThere) && !mealStillThere.deletedAt);

  r = await call("GET", "/api/meals?type=cow", { cookie: cookieB });
  check("B's concentrated feed list does not include A's feed", !r.data.meals?.some((m) => m.name === "Isolation mix"));

  r = await call("DELETE", `/api/photos/${photoA.insertedId}`, { cookie: cookieB });
  check("B cannot delete A's gallery photo", r.status === 404, `status ${r.status}`);
  const photoStillThere = await farmsDb.collection("photos").findOne({ _id: photoA.insertedId });
  check("A's gallery photo is untouched by B", Boolean(photoStillThere));

  r = await call("GET", "/api/photos", { cookie: cookieB });
  check("B's gallery does not include A's photo", !r.data.photos?.some((p) => p.url === "https://example.com/isolation.png"));

  r = await call("GET", "/api/farm", { cookie: cookieB });
  check("B sees only B's farm", r.data.farm?.farmName === "B Farm", `farm ${r.data.farm?.farmName}`);

  // ---- User A's data is intact ----
  r = await call("GET", animalPath, { cookie: cookieA });
  check("A still opens A's cattle", r.status === 200 && r.data.animal?.status === "active", `status ${r.status}`);

  r = await call("GET", "/api/animals?type=cow", { cookie: cookieA });
  check("A's cattle list still includes A's cow", r.data.animals?.some((a) => a._id === animalA));
  check("A's cow is still active (not sold by B)", r.data.animals?.find((a) => a._id === animalA)?.status === "active");
} finally {
  // ---- Clean up both accounts and everything they created ----
  const users = await userDb.collection("user").find({ email: { $in: Object.values(emails) } }).toArray();
  const userIds = users.map((u) => String(u._id));
  const userIdStrings = users.map((u) => u.id ?? String(u._id));
  const farms = await farmsDb.collection("farms").find({ ownerId: { $in: [...userIds, ...userIdStrings] } }).toArray();
  const farmIds = farms.map((f) => f._id);
  for (const name of ["animals", "rations", "ingredients", "ingredientPrices", "meals", "photos"]) {
    await farmsDb.collection(name).deleteMany({ farmId: { $in: farmIds } });
  }
  await farmsDb.collection("farms").deleteMany({ _id: { $in: farmIds } });
  await userDb.collection("session").deleteMany({ userId: { $in: [...userIds, ...userIdStrings] } });
  await userDb.collection("account").deleteMany({ userId: { $in: [...userIds, ...userIdStrings] } });
  await userDb.collection("user").deleteMany({ email: { $in: Object.values(emails) } });
  await mongo.close();
  console.log("cleanup done");
}

console.log(failures === 0 ? "\nAll isolation checks passed." : `\n${failures} isolation check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
