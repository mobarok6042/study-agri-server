// Checks that a price change updates a cattle's cost record. Creates a temporary account and farm,
// changes an ingredient price and a concentrated feed price, then deletes everything it created.
//   node --env-file=.env scripts/price-change-check.js
import "dotenv/config";
import { MongoClient } from "mongodb";

const PORT = Number(process.env.PORT) || 4000;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = process.env.CLIENT_ORIGIN;
const PASSWORD = "price-change-check-1";
const email = `pricecheck-${Date.now()}@example.com`;

const dayKey = (offset) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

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

try {
  await call("POST", "/api/auth/sign-up/email", null, { name: "Price Check", email, password: PASSWORD });
  const signIn = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

  await call("POST", "/api/farm", cookie, { farmName: "Price Check Farm", ownerName: "PC", location: "X", description: "X" });
  const start = dayKey(-3);
  let r = await call("POST", "/api/animals", cookie, { type: "cow", breed: "Jersey", buyingPrice: "1000", buyingDate: start, weight: "100", age: "24", notes: "" });
  const animalId = r.data.animal._id;

  await call("PUT", "/api/ingredients", cookie, { name: "PC grass", pricePerKg: 10, date: start, category: "fodder" });
  await call("PUT", "/api/ingredients", cookie, { name: "PC bran", pricePerKg: 40, date: start, category: "granular" });
  r = await call("POST", "/api/meals", cookie, {
    type: "cow",
    name: "PC mix",
    items: [{ ingredient: "PC bran", amount: 100 }],
  });
  const mealId = r.data.meal?._id;
  console.log("meal created:", r.status, r.status === 201 ? "" : JSON.stringify(r.data));

  r = await call("PUT", "/api/rations", cookie, {
    animalId,
    items: [
      { kind: "ingredient", ingredient: "PC grass", kgPer100kg: 10 },
      ...(mealId ? [{ kind: "meal", mealId, kgPer100kg: 2 }] : []),
    ],
  });
  console.log("ration saved:", r.status, r.status === 200 ? "" : JSON.stringify(r.data));

  const snapshot = async (label) => {
    const d = await call("GET", `/api/animals/${animalId}`, cookie);
    const p = d.data.periods?.[0];
    console.log(
      `${label.padEnd(28)} food ${d.data.summary.foodCost}  fodder ${d.data.summary.fodderCost}  period cost ${p?.cost}  total ${d.data.summary.totalCost}`
    );
    return d.data.summary;
  };

  const before = await snapshot("before any change");

  // Fodder price changes today.
  await call("PUT", "/api/ingredients", cookie, { name: "PC grass", pricePerKg: 20, date: dayKey(0), category: "fodder" });
  const afterFodder = await snapshot("fodder 10 -> 20 (today)");

  // Concentrated feed's ingredient price changes today.
  await call("PUT", "/api/ingredients", cookie, { name: "PC bran", pricePerKg: 80, date: dayKey(0), category: "granular" });
  const afterBran = await snapshot("bran 40 -> 80 (today)");

  const changed = afterFodder.totalCost !== before.totalCost && afterBran.totalCost !== afterFodder.totalCost;
  console.log(changed ? "\nRESULT: totals change when prices change." : "\nRESULT: totals did NOT change.");
  process.exitCode = changed ? 0 : 1;
} finally {
  const users = await userDb.collection("user").find({ email }).toArray();
  const ids = users.map((u) => String(u._id));
  const farms = await farmsDb.collection("farms").find({ ownerId: { $in: ids } }).toArray();
  const farmIds = farms.map((f) => f._id);
  for (const name of ["animals", "rations", "ingredients", "ingredientPrices", "meals", "photos"]) {
    await farmsDb.collection(name).deleteMany({ farmId: { $in: farmIds } });
  }
  await farmsDb.collection("farms").deleteMany({ _id: { $in: farmIds } });
  await userDb.collection("session").deleteMany({ userId: { $in: ids } });
  await userDb.collection("account").deleteMany({ userId: { $in: ids } });
  await userDb.collection("user").deleteMany({ email });
  await mongo.close();
  console.log("cleanup done");
}
