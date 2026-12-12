import { Router } from "express";
import { ObjectId } from "mongodb";
import { fromNodeHeaders } from "better-auth/node";
import { auth, farmsDb } from "./auth.js";
import { BREEDS } from "./breeds.js";
import { uploadPhoto, deletePhoto } from "./photo-host.js";

export const farmRouter = Router();

const TYPES = ["cow", "goat"];
const INGREDIENT_TYPES = ["granular", "supplement", "fodder"];
const IMAGE_PREFIX = "data:image/";

const str = (v) => (typeof v === "string" ? v.trim() : "");
const num = (v) => (v === "" || v === null || v === undefined ? NaN : Number(v));
const parseType = (v) => (TYPES.includes(v) ? v : null);

// "YYYY-MM-DD" -> Date at local midnight, or null if it isn't a valid day.
function parseDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ""));
  return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

// Signed-in check. Sets req.userId from the Better Auth session.
async function requireUser(req, res, next) {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
  if (!session) return res.status(401).json({ error: "Not signed in" });
  req.userId = session.user.id;
  next();
}

// Farm check. Sets req.farm to the signed-in user's farm.
async function requireFarm(req, res, next) {
  const farm = await farmsDb.collection("farms").findOne({ ownerId: req.userId });
  if (!farm) return res.status(404).json({ error: "Create your farm first" });
  req.farm = farm;
  next();
}

const guard = [requireUser, requireFarm];

// ---------- Farm profile ----------

farmRouter.get("/farm", requireUser, async (req, res) => {
  const farm = await farmsDb.collection("farms").findOne({ ownerId: req.userId });
  res.json({ farm });
});

farmRouter.post("/farm", requireUser, async (req, res) => {
  const body = req.body ?? {};
  const fields = {
    farmName: str(body.farmName),
    ownerName: str(body.ownerName),
    location: str(body.location),
    description: str(body.description),
  };
  const missing = Object.entries(fields)
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missing.length) {
    return res.status(400).json({ error: `Please fill in: ${missing.join(", ")}` });
  }

  const dpImage = body.dpImage || null;
  const coverImage = body.coverImage || null;
  if ((dpImage && !String(dpImage).startsWith(IMAGE_PREFIX)) ||
      (coverImage && !String(coverImage).startsWith(IMAGE_PREFIX))) {
    return res.status(400).json({ error: "Photos must be image files" });
  }

  const farms = farmsDb.collection("farms");
  if (await farms.findOne({ ownerId: req.userId })) {
    return res.status(409).json({ error: "You already have a farm" });
  }

  // Photos go to Cloudinary; the farm record keeps only the public links.
  let dp = null;
  let cover = null;
  try {
    [dp, cover] = await Promise.all([
      dpImage ? uploadPhoto(dpImage) : null,
      coverImage ? uploadPhoto(coverImage) : null,
    ]);
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }

  const farm = {
    ...fields,
    dpImage: dp?.url ?? null,
    dpImageDeleteUrl: dp?.deleteUrl ?? null,
    coverImage: cover?.url ?? null,
    coverImageDeleteUrl: cover?.deleteUrl ?? null,
    ownerId: req.userId,
    createdAt: new Date(),
  };
  const { insertedId } = await farms.insertOne(farm);
  res.status(201).json({ farm: { ...farm, _id: insertedId } });
});

// Replaces the farm's profile picture (dpImage) and/or cover photo (coverImage). Send only the one you change.
// The image it replaces is removed from Cloudinary.
farmRouter.put("/farm/images", ...guard, async (req, res) => {
  const body = req.body ?? {};
  const changes = [
    ["dpImage", "dpImageDeleteUrl", body.dpImage],
    ["coverImage", "coverImageDeleteUrl", body.coverImage],
  ].filter(([, , image]) => image !== undefined);
  if (changes.length === 0) return res.status(400).json({ error: "Choose a photo to update" });
  if (changes.some(([, , image]) => !image || !String(image).startsWith(IMAGE_PREFIX))) {
    return res.status(400).json({ error: "Photos must be image files" });
  }

  let uploaded;
  try {
    uploaded = await Promise.all(changes.map(([, , image]) => uploadPhoto(image)));
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }

  const $set = {};
  const replaced = [];
  changes.forEach(([field, deleteField], i) => {
    $set[field] = uploaded[i].url;
    $set[deleteField] = uploaded[i].deleteUrl;
    if (req.farm[deleteField]) replaced.push(req.farm[deleteField]);
  });
  await farmsDb.collection("farms").updateOne({ _id: req.farm._id }, { $set });
  await Promise.all(replaced.map((ref) => deletePhoto(ref)));

  const farm = await farmsDb.collection("farms").findOne({ _id: req.farm._id });
  res.json({ farm });
});

// Farm totals for the farm details page. Sold cattle use the same cost engine as the cattle pages, so the
// profit here matches the sold cattle page.
farmRouter.get("/farm/summary", ...guard, async (req, res) => {
  const animals = await farmsDb.collection("animals").find({ farmId: req.farm._id }).toArray();
  const [rations, pricing] = await Promise.all([
    farmsDb
      .collection("rations")
      .find({ farmId: req.farm._id, animalId: { $in: animals.map((a) => a._id) } })
      .toArray(),
    loadPricing(req.farm._id),
  ]);
  const docByAnimal = new Map(rations.map((r) => [String(r.animalId), r]));

  const counts = { total: animals.length, active: 0, sold: 0, activeCows: 0, activeGoats: 0 };
  let totalSellingPrice = 0;
  let totalProfit = 0;
  for (const a of animals) {
    if (a.status === "sold") {
      const cost = costReport(a, docByAnimal.get(String(a._id)), pricing).summary.totalCost;
      const price = Number(a.price) || 0;
      counts.sold += 1;
      totalSellingPrice += price;
      totalProfit += price - cost;
    } else {
      counts.active += 1;
      if (a.type === "cow") counts.activeCows += 1;
      if (a.type === "goat") counts.activeGoats += 1;
    }
  }

  res.json({
    counts,
    totalSellingPrice: round2(totalSellingPrice),
    totalProfit: round2(totalProfit),
  });
});

// ---------- Cattle (cows and goats) ----------

farmRouter.get("/animals", ...guard, async (req, res) => {
  const type = parseType(req.query.type);
  const filter = { farmId: req.farm._id, ...(type ? { type } : {}) };
  const animals = await farmsDb
    .collection("animals")
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();

  // Each animal gets its cost summary (day by day, from its buying day to today).
  const pricing = await loadPricing(req.farm._id);
  const rations = await farmsDb
    .collection("rations")
    .find({ farmId: req.farm._id, animalId: { $in: animals.map((a) => a._id) } })
    .toArray();
  const docByAnimal = new Map(rations.map((r) => [String(r.animalId), r]));
  res.json({
    animals: animals.map((a) => ({ ...a, cost: costReport(a, docByAnimal.get(String(a._id)), pricing).summary })),
  });
});

// ID format: C or G (cow / goat) + buying month (2 digits) + last 2 digits of the year
// + the animal's number bought that month (2 digits) + "00".  e.g. C12260100
function animalId(type, date, number) {
  const prefix = type === "cow" ? "C" : "G";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const year = String(date.getFullYear()).slice(-2);
  return `${prefix}${month}${year}${String(number).padStart(2, "0")}00`;
}

farmRouter.post("/animals", ...guard, async (req, res) => {
  const body = req.body ?? {};
  const type = parseType(body.type);
  if (!type) return res.status(400).json({ error: "Choose cow or goat" });

  const breed = str(body.breed);
  if (!BREEDS[type].includes(breed)) {
    return res.status(400).json({ error: "Choose a breed from the list" });
  }

  const buyingPrice = num(body.buyingPrice);
  if (!Number.isFinite(buyingPrice) || buyingPrice < 0) {
    return res.status(400).json({ error: "Enter the buying price" });
  }

  const liveWeight = num(body.weight);
  if (!Number.isFinite(liveWeight) || liveWeight <= 0) {
    return res.status(400).json({ error: "Enter the live weight in kg" });
  }

  const age = num(body.age);

  // Buying date comes from the form as YYYY-MM-DD; it defaults to today.
  let buyingDate = new Date();
  if (body.buyingDate) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(body.buyingDate));
    if (!match) return res.status(400).json({ error: "Invalid buying date" });
    buyingDate = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  }

  const photo = body.photo || null;
  if (photo && !String(photo).startsWith(IMAGE_PREFIX)) {
    return res.status(400).json({ error: "Photo must be an image file" });
  }

  // Number of this animal type bought in the same month and year, plus one.
  const animals = farmsDb.collection("animals");
  const monthStart = new Date(buyingDate.getFullYear(), buyingDate.getMonth(), 1);
  const nextMonth = new Date(buyingDate.getFullYear(), buyingDate.getMonth() + 1, 1);
  const boughtThatMonth = await animals.countDocuments({
    farmId: req.farm._id,
    type,
    buyingDate: { $gte: monthStart, $lt: nextMonth },
  });
  const idNumber = animalId(type, buyingDate, boughtThatMonth + 1);

  let uploaded = null;
  if (photo) {
    try {
      uploaded = await uploadPhoto(photo);
    } catch (err) {
      return res.status(502).json({ error: err.message });
    }
  }

  // Extra cost per day: optional on the form (defaults to 50); 0 or more.
  const extraInput = body.extraPerDay === undefined || body.extraPerDay === "" ? DEFAULT_EXTRA_PER_DAY : num(body.extraPerDay);
  if (!Number.isFinite(extraInput) || extraInput < 0) {
    return res.status(400).json({ error: "Enter the extra cost per day (0 or more)" });
  }

  const animal = {
    farmId: req.farm._id,
    type,
    tag: idNumber,
    idNumber,
    breed,
    buyingDate,
    buyingPrice,
    extraPerDay: extraInput,
    weight: liveWeight,
    weights: [{ date: buyingDate, kg: liveWeight }],
    age: Number.isFinite(age) && age >= 0 ? age : null,
    notes: str(body.notes),
    photo: uploaded?.url ?? null,
    photoDeleteUrl: uploaded?.deleteUrl ?? null,
    status: "active",
    createdAt: new Date(),
  };
  const { insertedId } = await animals.insertOne(animal);
  res.status(201).json({ animal: { ...animal, _id: insertedId } });
});

farmRouter.post("/animals/:id/sell", ...guard, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid animal id" });
  }
  const price = num(req.body?.price);
  if (!Number.isFinite(price) || price <= 0) {
    return res.status(400).json({ error: "Enter a selling price" });
  }

  const result = await farmsDb.collection("animals").updateOne(
    { _id: new ObjectId(req.params.id), farmId: req.farm._id, status: "active" },
    { $set: { status: "sold", price, soldAt: new Date() } }
  );
  if (result.matchedCount === 0) {
    return res.status(404).json({ error: "Animal not found or already sold" });
  }
  res.json({ ok: true });
});

// Changes one cattle's extra cost per day. Like ingredient prices, the new value applies to every day
// on feed, so the cattle's cost updates right away. Sold cattle keep their final cost.
farmRouter.put("/animals/:id/extra", ...guard, async (req, res) => {
  const animal = await farmAnimal(req, req.params.id);
  if (!animal) return res.status(404).json({ error: "Animal not found" });
  if (animal.status !== "active") return res.status(400).json({ error: "Sold cattle cannot change the extra cost" });
  const extraPerDay = num(req.body?.extraPerDay);
  if (!Number.isFinite(extraPerDay) || extraPerDay < 0) {
    return res.status(400).json({ error: "Enter the extra cost per day (0 or more)" });
  }
  await farmsDb.collection("animals").updateOne({ _id: animal._id, farmId: req.farm._id }, { $set: { extraPerDay } });
  res.json({ ok: true, extraPerDay });
});

// ---------- Ration, weight and cost (per animal) ----------

// Extra cost per day on top of food, in taka. Each cattle has its own value (set when it is added, and
// changed on its page). Cattle saved before this setting existed use the default.
const DEFAULT_EXTRA_PER_DAY = 50;

function extraPerDayOf(animal) {
  const value = animal.extraPerDay;
  return value !== undefined && value !== null && Number.isFinite(Number(value)) && Number(value) >= 0
    ? Number(value)
    : DEFAULT_EXTRA_PER_DAY;
}

const round2 = (n) => Math.round(n * 100) / 100;
const pad2 = (n) => String(n).padStart(2, "0");

// Local day helpers. Days are compared as "YYYY-MM-DD" strings.
function startOfDay(value) {
  const d = new Date(value);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
function keyOf(value) {
  const d = new Date(value);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function nextKey(key) {
  const [y, m, d] = key.split("-").map(Number);
  return keyOf(new Date(y, m - 1, d + 1));
}

// Finds an animal that belongs to the signed-in user's farm.
async function farmAnimal(req, id) {
  if (typeof id !== "string" || !ObjectId.isValid(id)) return null;
  return farmsDb.collection("animals").findOne({ _id: new ObjectId(id), farmId: req.farm._id });
}

// Saved prices, price history and concentrated feeds, used to cost rations day by day.
async function loadPricing(farmId) {
  const [ingredients, history, meals] = await Promise.all([
    farmsDb.collection("ingredients").find({ farmId }).toArray(),
    farmsDb.collection("ingredientPrices").find({ farmId }).sort({ date: 1, createdAt: 1 }).toArray(),
    farmsDb.collection("meals").find({ farmId }).toArray(),
  ]);
  const historyByName = new Map();
  for (const entry of history) {
    if (!historyByName.has(entry.name)) historyByName.set(entry.name, []);
    historyByName.get(entry.name).push({ key: keyOf(entry.date), price: entry.pricePerKg });
  }
  return {
    ingredientsByName: new Map(ingredients.map((i) => [i.name, i])),
    historyByName,
    mealsById: new Map(meals.map((m) => [String(m._id), m])),
  };
}

// Price used to cost an ingredient: its current price (the newest dated price saved). Every day of every
// cattle that uses it is costed at this price, so a price change updates those costs right away.
// The dated price history is kept for the price chart and is only a fallback here.
// `key` (the day) is accepted for callers but does not change the price.
function ingredientPriceOn(pricing, name, key) {
  const current = pricing.ingredientsByName.get(name);
  if (current && typeof current.pricePerKg === "number") return current.pricePerKg;
  const history = pricing.historyByName.get(name) ?? [];
  return history.length ? history[history.length - 1].price : null;
}

// Cost per kg of a concentrated feed, from its ingredients' current prices.
// Returns null, and records the names, if an ingredient has no price.
function mealCostOn(meal, pricing, key, missing) {
  let cost = 0;
  let kg = 0;
  let complete = true;
  for (const item of meal.items) {
    const price = ingredientPriceOn(pricing, item.ingredient, key);
    if (price === null) {
      missing.add(item.ingredient);
      complete = false;
    } else {
      cost += item.kg * price;
    }
    kg += item.kg;
  }
  return complete && kg > 0 ? cost / kg : null;
}

// Ration versions, oldest first. Each one applies from its start day until the next one.
function rationVersions(doc, animal) {
  if (!doc) return [];
  if (Array.isArray(doc.versions)) {
    return doc.versions
      .map((v) => ({ effectiveFrom: startOfDay(v.effectiveFrom), key: keyOf(v.effectiveFrom), items: v.items ?? [] }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }
  // Rations saved before versions existed apply from the purchase day.
  if (!doc.items?.length) return [];
  return [{ effectiveFrom: startOfDay(animal.buyingDate), key: keyOf(animal.buyingDate), items: doc.items }];
}

// The ration version in force on a day.
function versionAt(versions, key) {
  let found = null;
  for (const v of versions) {
    if (v.key <= key) found = v;
    else break;
  }
  return found;
}

// Weight log, oldest first. The purchase weight is the first entry.
function weightSeries(animal) {
  const list = animal.weights?.length ? animal.weights : [{ date: animal.buyingDate, kg: animal.weight }];
  return list.map((w) => ({ key: keyOf(w.date), kg: w.kg })).sort((a, b) => a.key.localeCompare(b.key));
}

// Live weight in force on a day: the latest weight dated on or before it.
function weightAt(series, key) {
  let kg = series[0].kg;
  for (const w of series) {
    if (w.key <= key) kg = w.kg;
    else break;
  }
  return kg;
}

// Prices a ration on one day. Food kg = kg per 100 kg body weight x weight / 100.
// Cost = food kg x the food's price that day.
function priceLines(items, weight, key, pricing, missing) {
  return items.map((item) => {
    const kgPer100kg = Number(item.kgPer100kg) || 0;
    const kgPerDay = (kgPer100kg * weight) / 100;
    const isMeal = item.kind === "meal";
    const category = isMeal ? null : pricing.ingredientsByName.get(item.ingredient)?.category ?? null;
    // Groups for the cost breakdown: fodder, concentrated feed, or other ingredients.
    const group = isMeal ? "concentrate" : category === "fodder" ? "fodder" : "ingredient";
    let name;
    let pricePerKg;
    if (isMeal) {
      const meal = pricing.mealsById.get(String(item.mealId));
      name = meal ? meal.name : "Deleted concentrated feed";
      pricePerKg = meal ? mealCostOn(meal, pricing, key, missing) : null;
    } else {
      name = item.ingredient;
      pricePerKg = ingredientPriceOn(pricing, item.ingredient, key);
    }
    if (pricePerKg === null) missing.add(name);
    return {
      kind: isMeal ? "meal" : "ingredient",
      group,
      category,
      mealId: isMeal ? String(item.mealId) : undefined,
      ingredient: isMeal ? undefined : item.ingredient,
      name,
      kgPer100kg,
      kgPerDay,
      pricePerKg,
      costPerDay: pricePerKg === null ? 0 : pricePerKg * kgPerDay,
    };
  });
}

// Cost of one animal, counted day by day from its buying day to today (or to its sale day).
// Each day uses that day's weight and the ration in force that day, priced at the current ingredient prices.
//   daily cost  = food for the day + 50 taka
//   total cost  = buying price + food so far + 50 taka x days on feed
function costReport(animal, rationDoc, pricing, { withDaily = false } = {}) {
  const weights = weightSeries(animal);
  const versions = rationVersions(rationDoc, animal);
  // Farming counts from the buying day (day 1) until today, or until the sale day.
  const startKey = keyOf(animal.buyingDate);
  const endKey = keyOf(animal.soldAt ?? new Date());
  const buyingPrice = animal.buyingPrice ?? 0;
  const extraPerDay = extraPerDayOf(animal);
  const missing = new Set();
  const byFood = new Map();
  const daily = [];
  // One cost record per stretch of days on the same ration. A ration change starts a new record.
  const periods = [];
  let foodCost = 0;
  let fodderCost = 0;
  let days = 0;

  for (let key = startKey; key <= endKey; key = nextKey(key)) {
    days += 1;
    const weight = weightAt(weights, key);
    const version = versionAt(versions, key);
    const lines = priceLines(version?.items ?? [], weight, key, pricing, missing);
    // Fodder is its own cost, so food here is ingredients and concentrated feed only (no double count).
    const dayFodder = lines.filter((line) => line.group === "fodder").reduce((sum, line) => sum + line.costPerDay, 0);
    const dayFood = lines.filter((line) => line.group !== "fodder").reduce((sum, line) => sum + line.costPerDay, 0);
    foodCost += dayFood;
    fodderCost += dayFodder;

    if (withDaily) {
      const rationFrom = version ? version.key : null;
      let current = periods[periods.length - 1];
      if (!current || current.rationFrom !== rationFrom) {
        current = {
          rationFrom,
          from: key,
          to: key,
          days: 0,
          ration: lines.map((line) => ({ name: line.name, kgPer100kg: line.kgPer100kg })),
          foodCost: 0,
          fodderCost: 0,
          extraCost: 0,
        };
        periods.push(current);
      }
      current.to = key;
      current.days += 1;
      current.foodCost += dayFood;
      current.fodderCost += dayFodder;
      current.extraCost += extraPerDay;
    }

    for (const line of lines) {
      const id = `${line.kind}:${line.kind === "meal" ? line.mealId : line.name}`;
      const row = byFood.get(id) ?? { kind: line.kind, group: line.group, name: line.name, kg: 0, cost: 0 };
      row.kg += line.kgPerDay;
      row.cost += line.costPerDay;
      byFood.set(id, row);
    }

    if (withDaily) {
      daily.push({
        date: key,
        weight: round2(weight),
        feedKg: round2(lines.reduce((sum, line) => sum + line.kgPerDay, 0)),
        feedCost: round2(dayFood),
        fodderCost: round2(dayFodder),
        extra: extraPerDay,
        total: round2(dayFood + dayFodder + extraPerDay),
        totalSoFar: round2(buyingPrice + foodCost + fodderCost + extraPerDay * days),
      });
    }
  }

  // The ration and prices as of today (or the sale day), for the current ration panel.
  const endWeight = weightAt(weights, endKey);
  const endVersion = versionAt(versions, endKey);
  const endLines = priceLines(endVersion?.items ?? [], endWeight, endKey, pricing, missing);
  const dailyFodder = endLines.filter((line) => line.group === "fodder").reduce((sum, line) => sum + line.costPerDay, 0);
  const dailyFood = endLines.filter((line) => line.group !== "fodder").reduce((sum, line) => sum + line.costPerDay, 0);
  const extraCost = extraPerDay * days;

  // Each record's cost and the running total, starting from the buying price.
  let running = buyingPrice;
  for (const period of periods) {
    period.foodCost = round2(period.foodCost);
    period.fodderCost = round2(period.fodderCost);
    period.extraCost = round2(period.extraCost);
    period.cost = round2(period.foodCost + period.fodderCost + period.extraCost);
    running = round2(running + period.cost);
    period.totalTillDate = running;
  }

  return {
    weight: endWeight,
    ration: { effectiveFrom: endVersion ? endVersion.key : null, items: endLines },
    summary: {
      buyingPrice,
      daysOnFeed: days,
      foodCost: round2(foodCost),
      fodderCost: round2(fodderCost),
      extraCost,
      // Total cost = every cost: buying price + food + fodder + extra. Food and fodder never overlap.
      totalCost: round2(buyingPrice + foodCost + fodderCost + extraCost),
      extraPerDay,
      foodPerDay: round2(dailyFood),
      fodderPerDay: round2(dailyFodder),
      dailyCost: round2(dailyFood + dailyFodder + extraPerDay),
      feedKgPerDay: round2(endLines.reduce((sum, line) => sum + line.kgPerDay, 0)),
      currentWeight: endWeight,
    },
    byFood: [...byFood.values()].map((row) => ({ ...row, kg: round2(row.kg), cost: round2(row.cost) })),
    missingPrices: [...missing],
    ...(withDaily ? { daily, periods } : {}),
  };
}

farmRouter.get("/rations", ...guard, async (req, res) => {
  const animal = await farmAnimal(req, req.query.animalId);
  if (!animal) return res.status(404).json({ error: "Animal not found" });
  const doc = await farmsDb.collection("rations").findOne({ farmId: req.farm._id, animalId: animal._id });
  const pricing = await loadPricing(req.farm._id);
  res.json(costReport(animal, doc, pricing));
});

// Saves the whole ration from today on. Earlier days keep the ration they had, so a change
// never rewrites past costs. The first ration applies from the purchase day.
// Each row is an ingredient ({ kind: "ingredient", ingredient }) or a concentrated feed
// saved for this animal type ({ kind: "meal", mealId }), with kgPer100kg.
farmRouter.put("/rations", ...guard, async (req, res) => {
  const body = req.body ?? {};
  const animal = await farmAnimal(req, body.animalId);
  if (!animal) return res.status(404).json({ error: "Animal not found" });
  if (animal.status !== "active") return res.status(400).json({ error: "Sold animals have no ration to update" });
  if (!Array.isArray(body.items)) return res.status(400).json({ error: "Invalid ration" });

  const pricing = await loadPricing(req.farm._id);
  const items = [];
  for (const row of body.items) {
    const kgPer100kg = num(row.kgPer100kg);
    if (!Number.isFinite(kgPer100kg) || kgPer100kg <= 0) {
      return res.status(400).json({ error: "Each food needs an amount above 0 kg per 100 kg body weight" });
    }
    if (row.kind === "meal") {
      const mealId = str(row.mealId);
      const meal = ObjectId.isValid(mealId) ? pricing.mealsById.get(mealId) : null;
      if (!meal || meal.deletedAt || meal.type !== animal.type) {
        return res.status(400).json({ error: "Choose a concentrated feed saved for this animal type" });
      }
      items.push({ kind: "meal", mealId, kgPer100kg });
    } else {
      const ingredient = str(row.ingredient);
      if (!pricing.ingredientsByName.has(ingredient)) {
        return res.status(400).json({ error: `Unknown ingredient: ${ingredient || "(empty)"}` });
      }
      items.push({ kind: "ingredient", ingredient, kgPer100kg });
    }
  }

  const rations = farmsDb.collection("rations");
  const doc = await rations.findOne({ farmId: req.farm._id, animalId: animal._id });
  const versions = rationVersions(doc, animal).map((v) => ({ effectiveFrom: v.effectiveFrom, items: v.items }));
  const last = versions[versions.length - 1];
  if (!last) {
    versions.push({ effectiveFrom: startOfDay(animal.buyingDate), items });
  } else if (keyOf(last.effectiveFrom) >= keyOf(new Date())) {
    // Already set to start today (or later): just replace it.
    last.items = items;
  } else {
    versions.push({ effectiveFrom: startOfDay(new Date()), items });
  }

  await rations.updateOne(
    { farmId: req.farm._id, animalId: animal._id },
    { $set: { versions, updatedAt: new Date() }, $unset: { items: "" } },
    { upsert: true }
  );
  res.json(costReport(animal, { versions }, pricing));
});

// One animal in full: details, weight log, current ration and the day-by-day cost.
farmRouter.get("/animals/:id", ...guard, async (req, res) => {
  const animal = await farmAnimal(req, req.params.id);
  if (!animal) return res.status(404).json({ error: "Animal not found" });
  const [doc, pricing] = await Promise.all([
    farmsDb.collection("rations").findOne({ farmId: req.farm._id, animalId: animal._id }),
    loadPricing(req.farm._id),
  ]);
  res.json({
    animal,
    weights: weightSeries(animal),
    ...costReport(animal, doc, pricing, { withDaily: true }),
  });
});

// Adds or replaces one cattle's photo. The image is hosted on Cloudinary.
// When a photo is replaced, it is kept as previousPhoto so the detail page can show before and after.
// Only one earlier photo is kept: the one it replaces is removed from Cloudinary.
farmRouter.put("/animals/:id/photo", ...guard, async (req, res) => {
  const animal = await farmAnimal(req, req.params.id);
  if (!animal) return res.status(404).json({ error: "Animal not found" });
  const photo = req.body?.photo;
  if (!photo || !String(photo).startsWith(IMAGE_PREFIX)) {
    return res.status(400).json({ error: "Choose an image file" });
  }

  let uploaded;
  try {
    uploaded = await uploadPhoto(photo);
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
  const update = { photo: uploaded.url, photoDeleteUrl: uploaded.deleteUrl };
  if (animal.photo) {
    update.previousPhoto = { url: animal.photo, deleteUrl: animal.photoDeleteUrl ?? null, replacedAt: new Date() };
  }
  await farmsDb.collection("animals").updateOne({ _id: animal._id }, { $set: update });
  if (animal.photo && animal.previousPhoto?.deleteUrl) {
    await deletePhoto(animal.previousPhoto.deleteUrl);
  }
  res.json({ photo: uploaded.url });
});

// Removes one cattle's photo (from the farm record and from Cloudinary).
farmRouter.delete("/animals/:id/photo", ...guard, async (req, res) => {
  const animal = await farmAnimal(req, req.params.id);
  if (!animal) return res.status(404).json({ error: "Animal not found" });
  await farmsDb.collection("animals").updateOne(
    { _id: animal._id },
    { $set: { photo: null, photoDeleteUrl: null } }
  );
  await deletePhoto(animal.photoDeleteUrl);
  res.json({ ok: true });
});

// Records a live weight from a date (default today). Food cost changes from that day on.
farmRouter.post("/animals/:id/weights", ...guard, async (req, res) => {
  const animal = await farmAnimal(req, req.params.id);
  if (!animal) return res.status(404).json({ error: "Animal not found" });
  if (animal.status !== "active") return res.status(400).json({ error: "Sold animals cannot get new weights" });

  const weight = num(req.body?.weight);
  if (!Number.isFinite(weight) || weight <= 0) return res.status(400).json({ error: "Enter the weight in kg" });
  const date = req.body?.date ? parseDay(req.body.date) : startOfDay(new Date());
  if (!date) return res.status(400).json({ error: "Invalid date" });
  if (date < startOfDay(animal.buyingDate)) {
    return res.status(400).json({ error: "The weight date cannot be before the buying date" });
  }

  const log = [
    ...(animal.weights?.length ? animal.weights : [{ date: animal.buyingDate, kg: animal.weight }]),
    { date, kg: weight },
  ];
  await farmsDb.collection("animals").updateOne({ _id: animal._id }, { $set: { weights: log } });
  res.status(201).json({ weights: weightSeries({ ...animal, weights: log }) });
});

// ---------- Food ingredient prices ----------

farmRouter.get("/ingredients", ...guard, async (req, res) => {
  const ingredients = await farmsDb
    .collection("ingredients")
    .find({ farmId: req.farm._id })
    .sort({ name: 1 })
    .toArray();
  res.json({ ingredients });
});

// Adds an ingredient or changes its price. Every price is also kept in the
// ingredientPrices history with its date, so the price chart can be drawn later.
farmRouter.put("/ingredients", ...guard, async (req, res) => {
  const name = str(req.body?.name);
  const pricePerKg = num(req.body?.pricePerKg);
  if (!name) return res.status(400).json({ error: "Enter an ingredient name" });
  if (!Number.isFinite(pricePerKg) || pricePerKg < 0) {
    return res.status(400).json({ error: "Enter a price of 0 or more" });
  }

  // Date of the price; defaults to today.
  let date = new Date();
  date.setHours(0, 0, 0, 0);
  if (req.body?.date) {
    date = parseDay(req.body.date);
    if (!date) return res.status(400).json({ error: "Invalid date" });
  }

  // Ingredient type: granular, supplement or fodder. Required for a new ingredient;
  // a price change without a type keeps the type already saved.
  const category = req.body?.category;
  if (category !== undefined && !INGREDIENT_TYPES.includes(category)) {
    return res.status(400).json({ error: "Choose granular, supplement or fodder" });
  }
  const ingredients = farmsDb.collection("ingredients");
  const existing = await ingredients.findOne({ farmId: req.farm._id, name });
  const type = category ?? existing?.category;
  if (!type) return res.status(400).json({ error: "Choose the ingredient type" });

  const history = farmsDb.collection("ingredientPrices");
  const latest = await history.findOne({ farmId: req.farm._id, name }, { sort: { date: -1 } });
  await history.insertOne({ farmId: req.farm._id, name, category: type, pricePerKg, date, createdAt: new Date() });

  // The current price follows the newest dated entry, so back-dated entries don't override it.
  if (!latest || date >= latest.date) {
    await ingredients.updateOne(
      { farmId: req.farm._id, name },
      { $set: { pricePerKg, priceDate: date, category: type, updatedAt: new Date() } },
      { upsert: true }
    );
  }
  res.json({ ok: true });
});

// Price history, optionally filtered by ingredient and date range (from / to are YYYY-MM-DD).
farmRouter.get("/ingredients/history", ...guard, async (req, res) => {
  const filter = { farmId: req.farm._id };
  const name = str(req.query.name);
  if (name) filter.name = name;

  const from = parseDay(req.query.from);
  const to = parseDay(req.query.to);
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = from;
    // "to" is inclusive, so include the whole last day.
    if (to) filter.date.$lt = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1);
  }

  const entries = await farmsDb
    .collection("ingredientPrices")
    .find(filter)
    .sort({ date: 1, createdAt: 1 })
    .toArray();
  res.json({ entries });
});

// ---------- Concentrated meals ----------

farmRouter.get("/meals", ...guard, async (req, res) => {
  const type = parseType(req.query.type);
  const filter = { farmId: req.farm._id, deletedAt: { $exists: false }, ...(type ? { type } : {}) };
  const meals = await farmsDb
    .collection("meals")
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ meals });
});

farmRouter.post("/meals", ...guard, async (req, res) => {
  const body = req.body ?? {};
  const type = parseType(body.type);
  const name = str(body.name);
  if (!type) return res.status(400).json({ error: "Choose cow or goat" });
  if (!name) return res.status(400).json({ error: "Enter a meal name" });
  if (!Array.isArray(body.items) || body.items.length === 0) {
    return res.status(400).json({ error: "Add at least one ingredient" });
  }

  // Prices come from the saved ingredients. Only granular and supplement ingredients go in a concentrate.
  const ingredients = await farmsDb
    .collection("ingredients")
    .find({ farmId: req.farm._id })
    .toArray();
  const byName = new Map(ingredients.map((i) => [i.name, i]));

  // Each item's "kg" is its weight in a batch that is based on 100 kg of granular feed:
  //  - granular: amount is a percentage of the mix, so kg = amount
  //  - supplement: amount is kg per 100 kg of granular feed, so kg = amount
  const items = [];
  for (const row of body.items) {
    const ingredient = str(row.ingredient);
    const found = byName.get(ingredient);
    if (!found) {
      return res.status(400).json({ error: `Unknown ingredient: ${ingredient || "(empty)"}` });
    }
    const amount = num(row.amount);
    if (found.category === "granular") {
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: `Percentage for ${ingredient} must be above 0` });
      }
      items.push({ ingredient, category: "granular", amount, kg: amount, pricePerKg: found.pricePerKg });
    } else if (found.category === "supplement") {
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: `Weight of ${ingredient} per 100 kg must be above 0` });
      }
      items.push({ ingredient, category: "supplement", amount, kg: amount, pricePerKg: found.pricePerKg });
    } else {
      const kind = found.category ? `a ${found.category} ingredient` : "missing its type";
      return res.status(400).json({
        error: `${ingredient} is ${kind}. Only granular and supplement ingredients go in a concentrate.`,
      });
    }
  }

  const granularItems = items.filter((i) => i.category === "granular");
  if (granularItems.length === 0) {
    return res.status(400).json({ error: "Add at least one granular ingredient" });
  }
  const granularTotal = granularItems.reduce((sum, i) => sum + i.amount, 0);
  if (Math.abs(granularTotal - 100) > 0.5) {
    return res.status(400).json({ error: `Granular percentages must add up to 100 (now ${granularTotal.toFixed(1)})` });
  }

  // Price per kg of the finished concentrate = total cost / total weight of the batch.
  const totalKg = items.reduce((sum, i) => sum + i.kg, 0);
  const totalCost = items.reduce((sum, i) => sum + i.kg * i.pricePerKg, 0);
  const costPerKg = totalCost / totalKg;

  const meal = {
    farmId: req.farm._id,
    type,
    name,
    items,
    totalKg: Math.round(totalKg * 100) / 100,
    totalCost: Math.round(totalCost * 100) / 100,
    costPerKg: Math.round(costPerKg * 100) / 100,
    createdAt: new Date(),
  };
  const { insertedId } = await farmsDb.collection("meals").insertOne(meal);
  res.status(201).json({ meal: { ...meal, _id: insertedId } });
});

// Deletes a saved concentrated feed from the list. The record is kept (marked deleted) so
// rations that used it keep their past costs; it can no longer be added to a ration.
farmRouter.delete("/meals/:id", ...guard, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid meal id" });
  const result = await farmsDb.collection("meals").updateOne(
    { _id: new ObjectId(req.params.id), farmId: req.farm._id, deletedAt: { $exists: false } },
    { $set: { deletedAt: new Date() } }
  );
  if (result.matchedCount === 0) return res.status(404).json({ error: "Concentrated feed not found" });
  res.json({ ok: true });
});

// ---------- Farm photo gallery (images hosted on Cloudinary) ----------

// Photos saved before visibility existed count as private.
const visibilityOf = (photo) => (photo.visibility === "public" ? "public" : "private");

farmRouter.get("/photos", ...guard, async (req, res) => {
  const photos = await farmsDb
    .collection("photos")
    .find({ farmId: req.farm._id })
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ photos: photos.map((p) => ({ ...p, visibility: visibilityOf(p) })) });
});

farmRouter.post("/photos", ...guard, async (req, res) => {
  const image = req.body?.image;
  if (!image || !String(image).startsWith(IMAGE_PREFIX)) {
    return res.status(400).json({ error: "Choose an image file" });
  }
  const visibility = req.body?.visibility ?? "private";
  if (visibility !== "public" && visibility !== "private") {
    return res.status(400).json({ error: "Visibility must be public or private" });
  }

  let uploaded;
  try {
    uploaded = await uploadPhoto(image);
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }

  const photo = {
    farmId: req.farm._id,
    url: uploaded.url,
    deleteUrl: uploaded.deleteUrl,
    visibility,
    createdAt: new Date(),
  };
  const { insertedId } = await farmsDb.collection("photos").insertOne(photo);
  res.status(201).json({ photo: { ...photo, _id: insertedId } });
});

farmRouter.delete("/photos/:id", ...guard, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid photo id" });
  }
  const photos = farmsDb.collection("photos");
  const photo = await photos.findOne({ _id: new ObjectId(req.params.id), farmId: req.farm._id });
  if (!photo) return res.status(404).json({ error: "Photo not found" });

  // Remove it from Cloudinary as well (best effort), then from the farm record.
  await deletePhoto(photo.deleteUrl);
  await photos.deleteOne({ _id: photo._id });
  res.json({ ok: true });
});

// Public photos from every farm, for signed-in users. Only what a viewer needs is returned:
// no delete references, so nobody can remove another farm's photo.
farmRouter.get("/community/photos", requireUser, async (req, res) => {
  const photos = await farmsDb
    .collection("photos")
    .find({ visibility: "public" })
    .sort({ createdAt: -1 })
    .limit(120)
    .toArray();
  const farmIds = [...new Set(photos.map((p) => String(p.farmId)))].map((id) => new ObjectId(id));
  const farms = await farmsDb
    .collection("farms")
    .find({ _id: { $in: farmIds } })
    .project({ farmName: 1, ownerId: 1 })
    .toArray();
  const farmById = new Map(farms.map((f) => [String(f._id), f]));
  res.json({
    photos: photos.map((p) => {
      const farm = farmById.get(String(p.farmId));
      return {
        _id: p._id,
        url: p.url,
        createdAt: p.createdAt,
        farmName: farm?.farmName ?? "Farm",
        mine: farm?.ownerId === req.userId,
      };
    }),
  });
});
