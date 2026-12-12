// Checks the farm details totals (active and sold cattle, selling cash, profit). Creates a temporary account and
// farm, adds three cattle, sells one, then deletes everything it created. Run with the server up:
//   node --env-file=.env scripts/farm-summary-check.js
import "dotenv/config";
import { MongoClient } from "mongodb";

const PORT = Number(process.env.PORT) || 4000;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = process.env.CLIENT_ORIGIN.split(",")[0].trim();
const PASSWORD = "farm-summary-1";
const email = `farmsummary-${Date.now()}@example.com`;
const SALE_PRICE = 5000;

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
try {
  await call("POST", "/api/auth/sign-up/email", null, { name: "Farm Summary", email, password: PASSWORD });
  const signIn = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const userDoc = await userDb.collection("user").findOne({ email });
  userId = userDoc?.id ?? String(userDoc?._id);

  await call("POST", "/api/farm", cookie, { farmName: "Summary Check Farm", ownerName: "SC", location: "X", description: "X" });
  const buyingDate = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const base = { buyingDate, weight: "100", age: "24", notes: "" };

  const addCattle = async (body) => {
    const res = await call("POST", "/api/animals", cookie, { ...base, ...body });
    if (res.status !== 201) throw new Error(`adding ${body.type} failed: ${res.status} ${res.data.error ?? ""}`);
    return res.data.animal;
  };
  const cow = await addCattle({ type: "cow", breed: "Jersey", buyingPrice: "1000" });
  await addCattle({ type: "goat", breed: "Beetal", buyingPrice: "500", weight: "30" });
  const soldCow = await addCattle({ type: "cow", breed: "Jersey", buyingPrice: "1200" });

  let r = await call("POST", `/api/animals/${soldCow._id}/sell`, cookie, { price: SALE_PRICE });
  check("cow sold for the test price", r.status === 200, `status ${r.status}`);

  const soldDetail = (await call("GET", `/api/animals/${soldCow._id}`, cookie)).data;
  const soldCost = soldDetail.summary?.totalCost ?? 0;

  r = await call("GET", "/api/farm/summary", cookie);
  const s = r.data;
  check("summary is returned", r.status === 200, `status ${r.status}`);
  check("active cattle counted", s.counts?.active === 2, `active ${s.counts?.active}`);
  check("active cows and goats split", s.counts?.activeCows === 1 && s.counts?.activeGoats === 1);
  check("sold cattle counted", s.counts?.sold === 1, `sold ${s.counts?.sold}`);
  check("total selling cash is the sale price", s.totalSellingPrice === SALE_PRICE, `${s.totalSellingPrice}`);
  check(
    "total profit is selling price minus the sold cattle's total cost",
    Math.abs(s.totalProfit - (SALE_PRICE - soldCost)) < 0.01,
    `${s.totalProfit} vs ${SALE_PRICE - soldCost}`
  );
  check("active cow is not counted as sold", cow && s.counts?.sold === 1);
} finally {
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

console.log(failures === 0 ? "\nAll farm summary checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
