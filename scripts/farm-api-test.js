// Temporary check for the farm routes. Run with the server up: node --env-file=.env scripts/farm-api-test.js
import "dotenv/config";
import { MongoClient } from "mongodb";
import { deletePhoto } from "../src/photo-host.js";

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
const userDb = mongo.db(process.env.MONGODB_DB);
const smokeDoc = await userDb.collection("user").findOne({ email: "smoke@example.com" });
// Better Auth exposes the user id as the MongoDB _id as a string.
const smoke = { id: smokeDoc._id.toString() };
await farmsDb.collection("farms").deleteMany({ ownerId: smoke.id }); // start clean

const farmBody = {
  farmName: "Test Farm",
  ownerName: "Smoke Test",
  location: "Dhaka",
  description: "Test farm",
  // No photo here: photo uploads are checked by scripts/photo-api-test.js (they go to Cloudinary).
  dpImage: null,
  coverImage: null,
};

let r = await api("GET", "/farm");
check("no farm yet -> null", r.status === 200 && r.data.farm === null, `status ${r.status}`);

r = await api("POST", "/farm", { ...farmBody, farmName: "" });
check("farm without name rejected", r.status === 400, r.data.error);

r = await api("POST", "/farm", { ...farmBody, dpImage: "not-an-image" });
check("non-image photo rejected", r.status === 400, r.data.error);

r = await api("POST", "/farm", farmBody);
check("create farm", r.status === 201, `status ${r.status}`);

r = await api("POST", "/farm", farmBody);
check("second farm rejected", r.status === 409, `status ${r.status}`);

r = await api("GET", "/farm");
check("get farm", r.data.farm?.farmName === "Test Farm");
check("no photo leaves cover null", r.data.farm?.coverImage === null);

r = await api("POST", "/animals", { type: "cow", breed: "Jersey", buyingPrice: 45000, buyingDate: "2026-12-15", weight: 310, age: 24 });
check("add cow", r.status === 201, `status ${r.status}`);
const animalId = r.data.animal?._id;

r = await api("POST", "/animals", { type: "goat", breed: "Beetal", buyingPrice: 9000, buyingDate: "2026-11-20", weight: 28 });
check("add goat", r.status === 201);
const goatId = r.data.animal?._id;

r = await api("POST", "/animals", { type: "sheep", tag: "S-1" });
check("unknown type rejected", r.status === 400);

r = await api("GET", "/animals?type=cow");
check("list only cows", r.data.animals?.length === 1 && r.data.animals[0].type === "cow");

r = await api("POST", `/animals/${animalId}/sell`, { price: 0 });
check("sell with zero price rejected", r.status === 400);

r = await api("POST", `/animals/${animalId}/sell`, { price: 45000 });
check("sell cow", r.status === 200, `status ${r.status}`);

r = await api("POST", `/animals/${animalId}/sell`, { price: 45000 });
check("cannot sell twice", r.status === 404);

r = await api("PUT", "/ingredients", { name: "Rice bran", pricePerKg: 30, category: "granular" });
check("set ingredient price", r.status === 200);
await api("PUT", "/ingredients", { name: "Mustard cake", pricePerKg: 60, category: "granular" });
await api("PUT", "/ingredients", { name: "Green grass", pricePerKg: 5, category: "fodder" });
r = await api("PUT", "/ingredients", { name: "Rice bran", pricePerKg: 32 });
check("update ingredient price", r.status === 200);
r = await api("GET", "/ingredients");
check("list ingredients", r.data.ingredients?.length === 3);

r = await api("PUT", "/rations", { animalId: goatId, items: [{ kind: "ingredient", ingredient: "Green grass", kgPer100kg: 20 }, { kind: "ingredient", ingredient: "Rice bran", kgPer100kg: 2 }] });
check("save goat ration", r.status === 200);
r = await api("GET", `/rations?animalId=${goatId}`);
check("read goat ration", r.data.ration?.items?.length === 2);
// Goat is 28 kg: grass 20 kg/100 kg = 5.6 kg x 5 = 28 kg x 5 taka; bran 2 kg/100 kg = 0.56 kg x 32 = 17.92; food 45.92 + 50 extra = 95.92.
check("daily cost at 28 kg (grass 5/kg, bran 32/kg, +50)", Math.abs(r.data.summary.dailyCost - 95.92) < 0.01, `daily ${r.data.summary.dailyCost}`);
check("days on feed counted from buying date", r.data.summary.daysOnFeed >= 1, `days ${r.data.summary.daysOnFeed}`);
check("total cost = buying price + food + fodder + extra", Math.abs(r.data.summary.totalCost - (9000 + r.data.summary.foodCost + r.data.summary.fodderCost + 50 * r.data.summary.daysOnFeed)) < 0.05, `total ${r.data.summary.totalCost}`);
check("item costs add up to food + fodder, each counted once", Math.abs(r.data.byFood.reduce((s, row) => s + row.cost, 0) - (r.data.summary.foodCost + r.data.summary.fodderCost)) < 0.05, `items ${r.data.byFood.reduce((s, row) => s + row.cost, 0)}`);
r = await api("GET", `/rations?animalId=${animalId}`);
check("each animal has its own ration (sold cow empty)", r.data.ration?.items?.length === 0);
r = await api("PUT", "/rations", { animalId, items: [{ kind: "ingredient", ingredient: "Rice bran", kgPer100kg: 1 }] });
check("sold cow ration rejected", r.status === 400, r.data.error);
r = await api("GET", "/rations?animalId=000000000000000000000000");
check("unknown animal ration rejected", r.status === 404);

r = await api("POST", "/meals", { type: "cow", name: "Mix A", items: [{ ingredient: "Rice bran", amount: 60 }, { ingredient: "Mustard cake", amount: 40 }] });
check("create meal", r.status === 201, `status ${r.status}`);
// Rice bran was updated to 32/kg above: 0.6 * 32 + 0.4 * 60 = 43.2
check("meal cost computed", r.data.meal?.costPerKg === 43.2, `cost ${r.data.meal?.costPerKg}`);
const mixAId = r.data.meal?._id;

// Supplement: 2 kg per 100 kg of granular feed at 100/kg.
// Batch 102 kg, cost 60*32 + 40*60 + 2*100 = 4520, so 4520 / 102 = 44.31 per kg.
await api("PUT", "/ingredients", { name: "Mineral mix", pricePerKg: 100, category: "supplement" });
r = await api("POST", "/meals", { type: "cow", name: "Mix B", items: [{ ingredient: "Rice bran", amount: 60 }, { ingredient: "Mustard cake", amount: 40 }, { ingredient: "Mineral mix", amount: 2 }] });
check("meal with supplement computed", r.data.meal?.costPerKg === 44.31 && r.data.meal?.totalKg === 102, `cost ${r.data.meal?.costPerKg}, kg ${r.data.meal?.totalKg}`);

r = await api("POST", "/meals", { type: "cow", name: "Bad", items: [{ ingredient: "Rice bran", amount: 50 }] });
check("meal not adding to 100 rejected", r.status === 400, r.data.error);

r = await api("POST", "/meals", { type: "cow", name: "Bad2", items: [{ ingredient: "Unknown", amount: 100 }] });
check("unknown ingredient in meal rejected", r.status === 400);

r = await api("POST", "/meals", { type: "cow", name: "Bad3", items: [{ ingredient: "Rice bran", amount: 100 }, { ingredient: "Green grass", amount: 5 }] });
check("fodder rejected from concentrate", r.status === 400, r.data.error);

r = await api("GET", "/meals?type=cow");
check("list meals", r.data.meals?.length === 2);

r = await api("PUT", "/rations", { animalId: goatId, items: [{ kind: "meal", mealId: mixAId, kgPer100kg: 3 }] });
check("cow concentrate rejected for a goat", r.status === 400, r.data.error);

r = await api("POST", "/meals", { type: "goat", name: "Goat mix", items: [{ ingredient: "Rice bran", amount: 100 }] });
check("goat concentrate saved (32/kg)", r.status === 201 && r.data.meal?.costPerKg === 32, `cost ${r.data.meal?.costPerKg}`);
const goatMealId = r.data.meal?._id;

r = await api("PUT", "/rations", { animalId: goatId, items: [
  { kind: "ingredient", ingredient: "Green grass", kgPer100kg: 20 },
  { kind: "ingredient", ingredient: "Rice bran", kgPer100kg: 2 },
  { kind: "meal", mealId: goatMealId, kgPer100kg: 3 },
] });
// Adds 3 kg/100 kg x 28 kg = 0.84 kg x 32 = 26.88 to the 95.92 above, so the daily cost is 122.80.
check("concentrate added to ration (daily 122.80)", r.status === 200 && Math.abs(r.data.summary.dailyCost - 122.8) < 0.01, `daily ${r.data.summary.dailyCost}`);
check("fodder (green grass) per day at 28 kg = 28", Math.abs(r.data.summary.fodderPerDay - 28) < 0.01, `fodder ${r.data.summary.fodderPerDay}`);
r = await api("PUT", "/rations", { animalId: goatId, items: [{ kind: "meal", mealId: "000000000000000000000000", kgPer100kg: 1 }] });
check("unknown concentrate rejected", r.status === 400);
r = await api("PUT", "/rations", { animalId: goatId, items: [{ kind: "ingredient", ingredient: "Nope", kgPer100kg: 1 }] });
check("unknown ingredient in ration rejected", r.status === 400);
r = await api("PUT", "/rations", { animalId: goatId, items: [{ kind: "ingredient", ingredient: "Rice bran", kgPer100kg: 0 }] });
check("zero amount in ration rejected", r.status === 400);
r = await api("GET", "/animals?type=goat");
check("cattle list includes total cost", typeof r.data.animals?.[0]?.cost?.totalCost === "number");

r = await api("POST", `/animals/${goatId}/weights`, { weight: 30 });
check("record a new weight (today)", r.status === 201, `status ${r.status}`);
r = await api("POST", `/animals/${goatId}/weights`, { weight: 30, date: "2026-11-01" });
check("weight before buying date rejected", r.status === 400, r.data.error);

r = await api("GET", `/animals/${goatId}`);
check("detail page data loads", r.status === 200 && r.data.animal?._id === goatId);
// 30 kg: grass 6 kg x 5 + bran 0.6 kg x 32 + concentrate 0.9 kg x 32 = 30 + 19.2 + 28.8 = 78, + 50 = 128.
check("today's daily cost uses today's weight (128)", Math.abs(r.data.summary.dailyCost - 128) < 0.01, `daily ${r.data.summary.dailyCost}`);
check("fodder per day follows the weight (30 kg = 30)", Math.abs(r.data.summary.fodderPerDay - 30) < 0.01, `fodder ${r.data.summary.fodderPerDay}`);
// Goat bought 2026-11-20: days farming = today minus the buying day, counting both.
const dayMs = 24 * 60 * 60 * 1000;
const today = new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate());
const expectedDays = Math.round((today - new Date(2026, 10, 20)) / dayMs) + 1;
check("days farming counted from the buying day", r.data.summary.daysOnFeed === expectedDays, `days ${r.data.summary.daysOnFeed}, expected ${expectedDays}`);
check("daily table has one row per day on feed", r.data.daily?.length === r.data.summary.daysOnFeed, `rows ${r.data.daily?.length}`);
const periodDays = (r.data.periods ?? []).reduce((sum, p) => sum + p.days, 0);
check("cost record covers every day on feed", periodDays === r.data.summary.daysOnFeed, `days ${periodDays}`);
check("cost record starts on the buying date", r.data.periods?.[0]?.from === r.data.daily?.[0]?.date, `from ${r.data.periods?.[0]?.from}`);
check("cost record ends with the total cost", Math.abs((r.data.periods?.at(-1)?.totalTillDate ?? 0) - r.data.summary.totalCost) < 0.05, `last ${r.data.periods?.at(-1)?.totalTillDate} vs ${r.data.summary.totalCost}`);check("current weight shown", r.data.summary.currentWeight === 30);
check("food cost by item listed", Array.isArray(r.data.byFood) && r.data.byFood.length === 3, `items ${r.data.byFood?.length}`);

r = await api("GET", `/animals/000000000000000000000000`);
check("unknown animal detail rejected", r.status === 404);
r = await api("GET", `/animals/${animalId}`);
check("sold cow detail loads", r.status === 200 && r.data.animal?.status === "sold");

r = await api("PUT", `/animals/${goatId}/photo`, { photo: "not-an-image" });
check("non-image cattle photo rejected", r.status === 400, r.data.error);
r = await api("PUT", "/animals/000000000000000000000000/photo", { photo: "data:image/png;base64,AAAA" });
check("cattle photo for unknown animal rejected", r.status === 404);

// The dialog sends the ration back as it read it: each row must keep its food name, so it can be removed or changed.
r = await api("GET", `/rations?animalId=${goatId}`);
const roundTrip = r.data.ration.items.map((item) =>
  item.kind === "meal" ? { kind: "meal", mealId: item.mealId, kgPer100kg: item.kgPer100kg } : { kind: "ingredient", ingredient: item.ingredient, kgPer100kg: item.kgPer100kg }
);
r = await api("PUT", "/rations", { animalId: goatId, items: roundTrip });
check("ration read back and saved unchanged", r.status === 200 && r.data.ration.items.length === 3, r.data.error);
check("ration rows keep their food names", r.data.ration.items.every((item) => item.name && !item.name.startsWith("undefined")));

// Deleting a concentrated feed hides it, but a ration that used it keeps its past cost.
r = await api("GET", `/animals/${goatId}`);
const dailyBefore = r.data.summary.dailyCost;
r = await api("DELETE", `/meals/${goatMealId}`);
check("delete concentrated feed", r.status === 200, `status ${r.status}`);
r = await api("GET", "/meals?type=goat");
check("deleted feed leaves the saved list", r.data.meals?.length === 0, `count ${r.data.meals?.length}`);
r = await api("GET", `/animals/${goatId}`);
check("deleted feed keeps its past cost", Math.abs(r.data.summary.dailyCost - dailyBefore) < 0.01, `daily ${r.data.summary.dailyCost}`);
r = await api("PUT", "/rations", { animalId: goatId, items: [{ kind: "meal", mealId: goatMealId, kgPer100kg: 1 }] });
check("deleted feed cannot go into a ration", r.status === 400, r.data.error);
r = await api("DELETE", `/meals/${goatMealId}`);
check("deleting a feed twice is rejected", r.status === 404);

// Where is the data stored?
const inFarms = await farmsDb.collection("farms").countDocuments({ ownerId: smoke.id });
const inUserDb = await userDb.collection("farms").countDocuments({ ownerId: smoke.id });
check("farm saved in farms database", inFarms === 1, `farms db: ${inFarms}, user db: ${inUserDb}`);

// Clean up test data
const testFarm = await farmsDb.collection("farms").findOne({ ownerId: smoke.id });
if (testFarm) {
  // Remove the test photos from Cloudinary too.
  for (const del of [testFarm.dpImageDeleteUrl, testFarm.coverImageDeleteUrl]) {
    await deletePhoto(del);
  }
  for (const c of ["animals", "rations", "ingredients", "ingredientPrices", "meals"]) {
    await farmsDb.collection(c).deleteMany({ farmId: testFarm._id });
  }
  await farmsDb.collection("farms").deleteOne({ _id: testFarm._id });
}
await mongo.close();

console.log(failures === 0 ? "\nAll farm checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
