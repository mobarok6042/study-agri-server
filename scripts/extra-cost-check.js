// Checks the extra cost per day that each cattle has. Creates a temporary account and farm, then deletes
// everything it created. Run with the server up:
//   node --env-file=.env scripts/extra-cost-check.js
import "dotenv/config";
import { MongoClient } from "mongodb";

const PORT = Number(process.env.PORT) || 4000;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = process.env.CLIENT_ORIGIN;
const PASSWORD = "extra-cost-check-1";
const email = `extracheck-${Date.now()}@example.com`;

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures += 1;
}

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
  await call("POST", "/api/auth/sign-up/email", null, { name: "Extra Check", email, password: PASSWORD });
  const signIn = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

  await call("POST", "/api/farm", cookie, { farmName: "Extra Check Farm", ownerName: "EC", location: "X", description: "X" });
  const buyingDate = dayKey(-3);

  // Cow added without an extra cost: gets the default of 50 a day.
  let r = await call("POST", "/api/animals", cookie, { type: "cow", breed: "Jersey", buyingPrice: "1000", buyingDate, weight: "100", age: "24", notes: "" });
  const cow = r.data.animal?._id;
  check("cow added without extra cost", r.status === 201 && Boolean(cow), `status ${r.status}`);

  // Goat added with its own extra cost.
  r = await call("POST", "/api/animals", cookie, { type: "goat", breed: "Beetal", buyingPrice: "500", buyingDate, weight: "30", age: "12", notes: "", extraPerDay: 30 });
  const goat = r.data.animal?._id;
  check("goat added with extra cost 30", r.status === 201 && r.data.animal?.extraPerDay === 30, `extra ${r.data.animal?.extraPerDay}`);

  r = await call("POST", "/api/animals", cookie, { type: "goat", breed: "Boer", buyingPrice: "1", buyingDate, weight: "30", age: "12", notes: "", extraPerDay: "-5" });
  check("negative extra cost rejected when adding", r.status === 400, `status ${r.status}`);

  let cowDetail = (await call("GET", `/api/animals/${cow}`, cookie)).data;
  check("cow uses the default 50 a day", cowDetail.summary?.extraPerDay === 50, `extra ${cowDetail.summary?.extraPerDay}`);
  const cowBefore = cowDetail.summary;

  // Change the cow's extra cost to 80: every day on feed is repriced.
  r = await call("PUT", `/api/animals/${cow}/extra`, cookie, { extraPerDay: 80 });
  check("cow extra cost changed to 80", r.status === 200 && r.data.extraPerDay === 80, `status ${r.status}`);

  cowDetail = (await call("GET", `/api/animals/${cow}`, cookie)).data;
  const days = cowDetail.summary.daysOnFeed;
  check("cow shows 80 a day", cowDetail.summary.extraPerDay === 80, `extra ${cowDetail.summary.extraPerDay}`);
  check(
    "cow daily cost rises by the change (30)",
    Math.abs(cowDetail.summary.dailyCost - cowBefore.dailyCost - 30) < 0.01,
    `${cowBefore.dailyCost} -> ${cowDetail.summary.dailyCost}`
  );
  check(
    "cow total cost rises by 30 per day on feed",
    Math.abs(cowDetail.summary.totalCost - cowBefore.totalCost - 30 * days) < 0.05,
    `${cowBefore.totalCost} -> ${cowDetail.summary.totalCost} over ${days} days`
  );
  check(
    "cow cost record uses 80 a day",
    Math.abs(cowDetail.periods.reduce((sum, p) => sum + p.extraCost, 0) - 80 * days) < 0.05,
    `extra in record ${cowDetail.periods.reduce((sum, p) => sum + p.extraCost, 0)}`
  );

  const goatDetail = (await call("GET", `/api/animals/${goat}`, cookie)).data;
  check("goat keeps its own 30 a day", goatDetail.summary?.extraPerDay === 30, `extra ${goatDetail.summary?.extraPerDay}`);

  for (const bad of [-1, "abc", "", null]) {
    r = await call("PUT", `/api/animals/${goat}/extra`, cookie, { extraPerDay: bad });
    check(`invalid extra cost ${JSON.stringify(bad)} rejected`, r.status === 400, `status ${r.status}`);
  }

  r = await call("PUT", `/api/animals/${goat}/extra`, cookie, { extraPerDay: 0 });
  check("zero extra cost is allowed", r.status === 200);

  // A sold cattle keeps its final cost.
  await call("POST", `/api/animals/${cow}/sell`, cookie, { price: 20000 });
  r = await call("PUT", `/api/animals/${cow}/extra`, cookie, { extraPerDay: 10 });
  check("sold cattle cannot change its extra cost", r.status === 400, `status ${r.status}`);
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

console.log(failures === 0 ? "\nAll extra cost checks passed." : `\n${failures} extra cost check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
