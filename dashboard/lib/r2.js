// Cloudflare R2 over its S3 API — SigV4 needs only node:crypto, so no SDK. The
// Node twin of ../../storage.py. Lives outside api/ so Vercel doesn't turn it
// into a function.
//
// Env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_MEDIA_BUCKET
// (public: videos), R2_PRIVATE_BUCKET (state/, links/, account-adds/).
// R2_ENDPOINT overrides the API host; tests only.

const crypto = require("crypto");

const NEED = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_MEDIA_BUCKET", "R2_PRIVATE_BUCKET"];
const configured = () => NEED.every((k) => process.env[k]);
const media = () => process.env.R2_MEDIA_BUCKET;
const priv = () => process.env.R2_PRIVATE_BUCKET;

const sha256 = (d) => crypto.createHash("sha256").update(d).digest("hex");
const hmac = (k, m) => crypto.createHmac("sha256", k).update(m).digest();
// RFC 3986, which S3 canonicalisation requires (encodeURIComponent leaves !'()* bare)
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

function sign(method, bucket, key, { query = {}, body = "", headers = {}, now = new Date() } = {}) {
  const endpoint = (process.env.R2_ENDPOINT || `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`).replace(/\/$/, "");
  const amzdate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const datestamp = amzdate.slice(0, 8);
  const path = `/${bucket}/${key.split("/").map(enc).join("/")}`;
  const qs = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k])}`).join("&");
  const payloadHash = sha256(body);
  const hdrs = { host: new URL(endpoint).host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzdate };
  for (const [k, v] of Object.entries(headers)) hdrs[k.toLowerCase()] = v;
  const names = Object.keys(hdrs).sort();
  const signed = names.join(";");
  const canon = [method, path, qs, names.map((k) => `${k}:${hdrs[k]}\n`).join(""), signed, payloadHash].join("\n");
  const scope = `${datestamp}/auto/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzdate, scope, sha256(canon)].join("\n");
  const signingKey = [datestamp, "auto", "s3", "aws4_request"].reduce((k, part) => hmac(k, part), "AWS4" + process.env.R2_SECRET_ACCESS_KEY);
  const signature = hmac(signingKey, toSign).toString("hex");
  hdrs.authorization = `AWS4-HMAC-SHA256 Credential=${process.env.R2_ACCESS_KEY_ID}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
  return { url: endpoint + path + (qs ? `?${qs}` : ""), headers: hdrs };
}

// Resolves to the Response for 2xx; throws an Error with .status/.body otherwise.
async function request(method, bucket, key, { query, body, contentType } = {}) {
  const { url, headers } = sign(method, bucket, key, { query, body: body || "", headers: contentType ? { "content-type": contentType } : {} });
  delete headers.host; // fetch sets it from the URL
  const r = await fetch(url, { method, headers, body, cache: "no-store" });
  if (r.ok) return r;
  const text = (await r.text().catch(() => "")).slice(0, 300);
  const err = new Error(`storage ${method} ${r.status}: ${text.slice(0, 140)}`);
  err.status = r.status;
  err.body = text;
  throw err;
}

// Parsed object, or null if the key doesn't exist. Every other failure throws —
// "couldn't read" must never look like "nothing there", or a later write would
// replace real data with an empty file.
async function getJson(bucket, key) {
  try {
    return await (await request("GET", bucket, key)).json();
  } catch (e) {
    if (e.status === 404 && e.body.includes("NoSuchKey")) return null;
    throw e;
  }
}

async function putJson(bucket, key, value) {
  await request("PUT", bucket, key, { body: JSON.stringify(value), contentType: "application/json" });
}

async function del(bucket, key) {
  await request("DELETE", bucket, key);
}

const unxml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

// [{ key, size }] for everything under a prefix.
async function list(bucket, prefix) {
  const out = [];
  let token = "";
  for (;;) {
    const query = { "list-type": "2", prefix, "max-keys": "1000" };
    if (token) query["continuation-token"] = token;
    const xml = await (await request("GET", bucket, "", { query })).text();
    for (const [, c] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      out.push({ key: unxml(c.match(/<Key>([\s\S]*?)<\/Key>/)[1]), size: Number(c.match(/<Size>(\d+)<\/Size>/)[1]) });
    }
    const next = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml) || !next) return out;
    token = unxml(next[1]);
  }
}

module.exports = { configured, media, priv, sign, getJson, putJson, del, list };
