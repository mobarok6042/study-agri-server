// Add-cattle check: breeds, live weight, buying price, generated IDs, cleanup.
// Needs the server running:  node --env-file=.env scripts/cattle-api-test.js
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

let r = await api("POST", "/farm", {
  farmName: "Cattle Test Farm",
  ownerName: "Smoke Test",
  location: "Dhaka",
  description: "Temporary farm for the cattle test",
});
check("create temporary farm", r.status === 201, `status ${r.status}`);

const base = { buyingDate: "2026-12-15", buyingPrice: "45000", weight: "310", age: "24", notes: "" };

r = await api("POST", "/animals", { type: "cow", ...base, breed: "Sindhi" });
check("unlisted breed rejected", r.status === 400, r.data.error);

r = await api("POST", "/animals", { type: "cow", ...base, breed: "Jersey", weight: "" });
check("live weight required", r.status === 400, r.data.error);

r = await api("POST", "/animals", { type: "cow", ...base, breed: "Jersey", buyingPrice: "" });
check("buying price required", r.status === 400, r.data.error);

r = await api("POST", "/animals", { type: "cow", ...base, breed: "Jersey", photo: "not-an-image" });
check("non-image photo rejected", r.status === 400, r.data.error);

r = await api("POST", "/animals", { type: "cow", ...base, breed: "Jersey" });
check("add first cow", r.status === 201, `status ${r.status}`);
check("first cow ID is C12260100", r.data.animal?.idNumber === "C12260100", r.data.animal?.idNumber);
check("cow stores type, breed, price, weight",
  r.data.animal?.type === "cow" && r.data.animal?.breed === "Jersey" &&
  r.data.animal?.buyingPrice === 45000 && r.data.animal?.weight === 310);

r = await api("POST", "/animals", { type: "cow", ...base, breed: "Sahiwal" });
check("second cow same month gets 02", r.data.animal?.idNumber === "C12260200", r.data.animal?.idNumber);

r = await api("POST", "/animals", { type: "goat", ...base, breed: "Beetal", buyingPrice: "9000", weight: "28" });
check("goat ID starts with G and counts separately", r.data.animal?.idNumber === "G12260100" && r.data.animal?.type === "goat", r.data.animal?.idNumber);

r = await api("POST", "/animals", { type: "goat", ...base, buyingDate: "2027-01-05", breed: "Boer", buyingPrice: "9500", weight: "30" });
check("new month restarts the number", r.data.animal?.idNumber === "G01270100", r.data.animal?.idNumber);

r = await api("POST", "/animals", { type: "goat", ...base, breed: "Jersey", buyingPrice: "1", weight: "1" });
check("cow breed rejected for goat", r.status === 400);

r = await api("GET", "/animals?type=cow");
check("cow list has only cows", r.data.animals?.length === 2 && r.data.animals.every((a) => a.type === "cow"));

// Clean up the temporary farm.
const testFarm = await farmsDb.collection("farms").findOne({ ownerId });
if (testFarm) {
  for (const c of ["animals", "rations", "ingredients", "meals", "photos"]) {
    await farmsDb.collection(c).deleteMany({ farmId: testFarm._id });
  }
  await farmsDb.collection("farms").deleteOne({ _id: testFarm._id });
}
await mongo.close();

console.log(failures === 0 ? "\nAll cattle checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
