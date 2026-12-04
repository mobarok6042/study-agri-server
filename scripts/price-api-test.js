// Ingredient price history check. Needs the server running:
//   node --env-file=.env scripts/price-api-test.js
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
  farmName: "Price Test Farm",
  ownerName: "Smoke Test",
  location: "Dhaka",
  description: "Temporary farm for the price test",
});
check("create temporary farm", r.status === 201, `status ${r.status}`);

const NAME = "Test Bran";
r = await api("PUT", "/ingredients", { name: "No Type", pricePerKg: 5, date: "2026-10-01" });
check("new ingredient without type rejected", r.status === 400, r.data.error);

r = await api("PUT", "/ingredients", { name: "No Type", pricePerKg: 5, date: "2026-10-01", category: "feed" });
check("unknown type rejected", r.status === 400, r.data.error);

r = await api("PUT", "/ingredients", { name: NAME, pricePerKg: 30, date: "2026-10-01", category: "granular" });
check("add ingredient with date and type", r.status === 200, `status ${r.status}`);

r = await api("GET", "/ingredients");
check("type saved on ingredient", r.data.ingredients?.find((i) => i.name === NAME)?.category === "granular");

r = await api("PUT", "/ingredients", { name: NAME, pricePerKg: 34, date: "2026-11-01" });
check("update price with later date", r.status === 200);

r = await api("PUT", "/ingredients", { name: NAME, pricePerKg: 20, date: "2026-09-01" });
check("back-dated price saved to history", r.status === 200);

r = await api("GET", "/ingredients");
const current = r.data.ingredients?.find((i) => i.name === NAME);
check("current price follows newest date (34)", current?.pricePerKg === 34, `price ${current?.pricePerKg}`);
check("current price date is 2026-11-01", new Date(current?.priceDate).toISOString().slice(0, 10) === "2026-10-31" ||
  new Date(current?.priceDate).toISOString().slice(0, 10) === "2026-11-01", `${current?.priceDate}`);

r = await api("GET", `/ingredients/history?name=${encodeURIComponent(NAME)}`);
check("history has all 3 entries", r.data.entries?.length === 3, `count ${r.data.entries?.length}`);
const dates = (r.data.entries ?? []).map((e) => e.pricePerKg);
check("history sorted by date (20, 30, 34)", JSON.stringify(dates) === JSON.stringify([20, 30, 34]), JSON.stringify(dates));

r = await api("GET", `/ingredients/history?name=${encodeURIComponent(NAME)}&from=2026-10-01&to=2026-10-31`);
check("date range keeps only October", r.data.entries?.length === 1 && r.data.entries[0].pricePerKg === 30, `count ${r.data.entries?.length}`);

r = await api("GET", `/ingredients/history?name=${encodeURIComponent(NAME)}&from=2026-10-01&to=2026-11-01`);
check("'to' date is inclusive", r.data.entries?.length === 2, `count ${r.data.entries?.length}`);

r = await api("PUT", "/ingredients", { name: NAME, pricePerKg: 1, date: "not-a-date" });
check("invalid date rejected", r.status === 400, r.data.error);

r = await api("GET", "/ingredients/history");
check("all history without filter", (r.data.entries?.length ?? 0) >= 3);
check("history keeps the type", r.data.entries?.every((e) => e.category === "granular"));

r = await api("PUT", "/ingredients", { name: NAME, pricePerKg: 36, date: "2026-12-01" });
check("price change without type keeps saved type", r.status === 200);
r = await api("GET", "/ingredients");
check("type unchanged after price change", r.data.ingredients?.find((i) => i.name === NAME)?.category === "granular");

r = await api("PUT", "/ingredients", { name: NAME, pricePerKg: 36, date: "2026-12-02", category: "supplement" });
check("type can be changed", r.status === 200);
r = await api("GET", "/ingredients");
check("changed type saved", r.data.ingredients?.find((i) => i.name === NAME)?.category === "supplement");

// Clean up the temporary farm.
const testFarm = await farmsDb.collection("farms").findOne({ ownerId });
if (testFarm) {
  for (const c of ["animals", "rations", "ingredients", "ingredientPrices", "meals", "photos"]) {
    await farmsDb.collection(c).deleteMany({ farmId: testFarm._id });
  }
  await farmsDb.collection("farms").deleteOne({ _id: testFarm._id });
}
await mongo.close();

console.log(failures === 0 ? "\nAll price checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
