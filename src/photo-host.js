import { createHash } from "node:crypto";

// Photo hosting on Cloudinary, called through its REST API (no SDK needed).
// Configure with CLOUDINARY_URL=cloudinary://<api_key>:<api_secret>@<cloud_name>,
// copied from the Cloudinary dashboard.
//
// Each stored photo keeps a "delete reference" next to its URL (the deleteUrl fields in MongoDB).
// For Cloudinary photos it is "cloudinary:<public_id>". Older photos uploaded to imgbb keep
// their imgbb delete link (an https URL); deletePhoto still accepts those.

const FOLDER = "study-agri";
const PREFIX = "cloudinary:";

function config() {
  const raw = process.env.CLOUDINARY_URL;
  if (!raw) throw new Error("Photo hosting is not configured (CLOUDINARY_URL missing)");
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("CLOUDINARY_URL is not valid (expected cloudinary://<api_key>:<api_secret>@<cloud_name>)");
  }
  const cfg = { apiKey: decodeURIComponent(u.username), apiSecret: decodeURIComponent(u.password), cloudName: u.hostname };
  if (u.protocol !== "cloudinary:" || !cfg.apiKey || !cfg.apiSecret || !cfg.cloudName) {
    throw new Error("CLOUDINARY_URL is not valid (expected cloudinary://<api_key>:<api_secret>@<cloud_name>)");
  }
  return cfg;
}

// Signs params as Cloudinary requires: sorted key=value pairs joined by &, plus the secret, SHA-1.
function signedForm(params, cfg) {
  const timestamp = Math.floor(Date.now() / 1000);
  const all = { ...params, timestamp };
  const toSign = Object.keys(all)
    .sort()
    .map((k) => `${k}=${all[k]}`)
    .join("&");
  const form = new FormData();
  for (const [k, v] of Object.entries(all)) form.append(k, String(v));
  form.append("api_key", cfg.apiKey);
  form.append("signature", createHash("sha1").update(toSign + cfg.apiSecret).digest("hex"));
  return form;
}

// Uploads a base64 data URL (data:image/...;base64,...) and returns its public link and delete reference.
export async function uploadPhoto(dataUrl) {
  const cfg = config();
  const form = signedForm({ folder: FOLDER }, cfg);
  form.append("file", dataUrl); // file is not part of the signature

  const res = await fetch(`https://api.cloudinary.com/v1_1/${cfg.cloudName}/image/upload`, {
    method: "POST",
    body: form,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.secure_url) {
    throw new Error(json?.error?.message || `Photo upload failed (${res.status})`);
  }
  return { url: json.secure_url, deleteUrl: PREFIX + json.public_id };
}

// Removes a hosted photo. Best effort: never throws, returns true when the host confirmed it.
export async function deletePhoto(deleteRef) {
  if (!deleteRef) return false;
  try {
    if (deleteRef.startsWith(PREFIX)) {
      const cfg = config();
      const form = signedForm({ public_id: deleteRef.slice(PREFIX.length) }, cfg);
      const res = await fetch(`https://api.cloudinary.com/v1_1/${cfg.cloudName}/image/destroy`, {
        method: "POST",
        body: form,
      });
      const json = await res.json().catch(() => ({}));
      return json.result === "ok";
    }
    if (/^https:\/\//.test(deleteRef)) {
      // Legacy imgbb delete link.
      const res = await fetch(deleteRef);
      return res.ok;
    }
  } catch {
    // ignore: deleting the hosted copy is best effort
  }
  return false;
}
