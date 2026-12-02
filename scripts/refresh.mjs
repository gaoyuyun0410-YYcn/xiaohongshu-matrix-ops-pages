import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ITERATIONS = 210_000;
const password = process.env.DASHBOARD_PASSWORD;
if (!password) throw new Error("DASHBOARD_PASSWORD secret is required");

function encrypt(value) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = pbkdf2Sync(password, salt, ITERATIONS, 32, "sha256");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return {
    version: 1,
    algorithm: "AES-256-GCM",
    kdf: "PBKDF2-SHA256",
    iterations: ITERATIONS,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    ciphertext: encrypted.toString("base64"),
    updatedAt: value.fetchedAt,
  };
}

function decrypt(envelope) {
  const salt = Buffer.from(envelope.salt, "base64");
  const iv = Buffer.from(envelope.iv, "base64");
  const encrypted = Buffer.from(envelope.ciphertext, "base64");
  const tag = encrypted.subarray(encrypted.length - 16);
  const body = encrypted.subarray(0, encrypted.length - 16);
  const key = pbkdf2Sync(password, salt, envelope.iterations, 32, "sha256");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8"));
}

const config = process.env.CHANNEL_CONFIG
  ? JSON.parse(process.env.CHANNEL_CONFIG)
  : decrypt(JSON.parse(await readFile(resolve(process.env.CONFIG_ENCRYPTED_PATH || "config.enc.json"), "utf8")));
if (!config?.accountId || !Array.isArray(config.channels) || !config.channels.length) throw new Error("Valid encrypted channel config is required");
const ownerOverrides = new Map(Object.entries(process.env.PROMOTION_OWNER_OVERRIDES
  ? JSON.parse(process.env.PROMOTION_OWNER_OVERRIDES)
  : {}).map(([key, owner]) => [key.trim().toLocaleLowerCase("zh-CN"), String(owner).trim()]));
let ownerOverrideMatches = 0;
const promotionWithOwner = (promotion) => {
  const [name, id] = promotion;
  const normalizedName = String(name).trim().toLocaleLowerCase("zh-CN");
  const normalizedId = String(id).trim().toLocaleLowerCase("zh-CN");
  let owner = ownerOverrides.get(normalizedName) ?? ownerOverrides.get(normalizedId);
  if (owner == null) {
    const embeddedMatches = [...ownerOverrides.entries()]
      .filter(([key]) => normalizedName.includes(key))
      .sort(([left], [right]) => right.length - left.length);
    if (embeddedMatches.length) owner = embeddedMatches[0][1];
  }
  if (owner == null) return promotion;
  ownerOverrideMatches += 1;
  const enriched = [...promotion];
  enriched[3] = owner;
  return enriched;
};
const ACCOUNT_ID = config.accountId;
const CHANNELS = config.channels;
const promotionAdditions = process.env.PROMOTION_ADDITIONS
  ? JSON.parse(process.env.PROMOTION_ADDITIONS)
  : [];
if (!Array.isArray(promotionAdditions) || promotionAdditions.some((promotion) => !Array.isArray(promotion) || promotion.length < 3)) {
  throw new Error("PROMOTION_ADDITIONS must be an array of [name, id, sourceUrl, channelName]");
}
const promotionsById = new Map((Array.isArray(config.promotions) ? config.promotions : []).map((promotion) => [promotion[1], promotion]));
let promotionAdditionsAdded = 0;
for (const addition of promotionAdditions) {
  if (!promotionsById.has(addition[1])) promotionAdditionsAdded += 1;
  promotionsById.set(addition[1], addition);
}
const PROMOTIONS = [...promotionsById.values()].map(promotionWithOwner);

async function fetchPreviousPayload() {
  const url = process.env.PREVIOUS_DATA_URL;
  if (!url) return null;
  try {
    const response = await fetch(`${url}?t=${Date.now()}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return null;
    return decrypt(await response.json());
  } catch (error) {
    console.warn(`Previous history unavailable: ${error instanceof Error ? error.message : "unknown"}`);
    return null;
  }
}

async function fetchChannel([name, id, sourceUrl], fetchedAt) {
  const endpoint = new URL("https://alliance.yunzhanxinxi.com/promotion/statistics");
  endpoint.searchParams.set("accountsid", ACCOUNT_ID);
  endpoint.searchParams.set("channelid", id);
  try {
    let response;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      response = await fetch(endpoint, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(25_000) });
      if (response.ok) break;
      if (attempt < 3) await new Promise((resolveDelay) => setTimeout(resolveDelay, attempt * 1_500));
    }
    if (!response?.ok) throw new Error(`HTTP ${response?.status ?? "unknown"}`);
    const payload = await response.json();
    if (payload?.code !== 200 || !payload?.data) throw new Error(`source code ${payload?.code ?? "unknown"}`);
    const sourceRows = Array.isArray(payload.data.statistics_list) ? payload.data.statistics_list : [];
    const total = payload.data.statistics_total || {};
    return {
      channel: {
        name,
        id,
        sourceUrl,
        status: "ok",
        error: null,
        total: {
          orders: Number(total.valid_num),
          commission: Number(total.estimate_valid_amount),
          gmv: Number(total.valid_amount),
          orders30d: Number(total.days_valid_num),
          commission30d: Number(total.days_estimate_valid_amount),
          gmv30d: Number(total.days_valid_amount),
        },
        sourceRowCount: sourceRows.length,
      },
      rows: sourceRows.map((row) => ({
        channel_id: id,
        channel_name: name,
        stat_date: row.statistics_date,
        orders: Number(row.valid_num),
        commission: Number(row.estimate_valid_amount),
        gmv: Number(row.valid_amount),
        observed_at: fetchedAt,
      })),
    };
  } catch (error) {
    return {
      channel: { name, id, sourceUrl, status: "error", error: error instanceof Error ? error.message : "unknown", total: null, sourceRowCount: 0 },
      rows: [],
    };
  }
}

async function fetchPromotion([name, id, sourceUrl, channelName], fetchedAt) {
  const endpoint = new URL("https://alliance.yunzhanxinxi.com/promotion/statistics");
  endpoint.searchParams.set("accountsid", ACCOUNT_ID);
  endpoint.searchParams.set("promotionid", id);
  try {
    let response;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      response = await fetch(endpoint, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(25_000) });
      if (response.ok) break;
      if (attempt < 3) await new Promise((resolveDelay) => setTimeout(resolveDelay, attempt * 1_500));
    }
    if (!response?.ok) throw new Error(`HTTP ${response?.status ?? "unknown"}`);
    const payload = await response.json();
    if (payload?.code !== 200 || !payload?.data) throw new Error(`source code ${payload?.code ?? "unknown"}`);
    const sourceRows = Array.isArray(payload.data.statistics_list) ? payload.data.statistics_list : [];
    const total = payload.data.statistics_total || {};
    const promotionName = String(payload.data.valuesName || name).trim();
    return {
      promotion: {
        name: promotionName,
        id,
        sourceUrl,
        channelName,
        status: "ok",
        error: null,
        total: {
          orders: Number(total.valid_num),
          commission: Number(total.estimate_valid_amount),
          gmv: Number(total.valid_amount),
          orders30d: Number(total.days_valid_num),
          commission30d: Number(total.days_estimate_valid_amount),
          gmv30d: Number(total.days_valid_amount),
        },
        sourceRowCount: sourceRows.length,
      },
      rows: sourceRows.map((row) => ({
        promotion_id: id,
        promotion_name: promotionName,
        channel_name: channelName,
        stat_date: row.statistics_date,
        orders: Number(row.valid_num),
        commission: Number(row.estimate_valid_amount),
        gmv: Number(row.valid_amount),
        observed_at: fetchedAt,
      })),
    };
  } catch (error) {
    return {
      promotion: { name, id, sourceUrl, channelName, status: "error", error: error instanceof Error ? error.message : "unknown", total: null, sourceRowCount: 0 },
      rows: [],
    };
  }
}

const fetchedAt = new Date().toISOString();
const previousPayload = await fetchPreviousPayload();
const results = [];
for (let index = 0; index < CHANNELS.length; index += 3) {
  results.push(...await Promise.all(CHANNELS.slice(index, index + 3).map((channel) => fetchChannel(channel, fetchedAt))));
}
const promotionResults = [];
for (let index = 0; index < PROMOTIONS.length; index += 6) {
  promotionResults.push(...await Promise.all(PROMOTIONS.slice(index, index + 6).map((promotion) => fetchPromotion(promotion, fetchedAt))));
}
const outputPath = process.env.OUTPUT_PATH ? resolve(process.env.OUTPUT_PATH) : resolve(dirname(fileURLToPath(import.meta.url)), "..", "data.enc.json");
await mkdir(dirname(outputPath), { recursive: true });

const activeChannelIds = new Set(CHANNELS.map(([, id]) => id));
const activePromotionIds = new Set(PROMOTIONS.map(([, id]) => id));
const promotionChannelById = new Map(PROMOTIONS.map(([, id, , channelName]) => [id, channelName]));
const previousRows = previousPayload?.accountId === ACCOUNT_ID
  ? (previousPayload.rows || []).filter((row) => activeChannelIds.has(row.channel_id))
  : [];
const previousPromotionRows = previousPayload?.accountId === ACCOUNT_ID
  ? (previousPayload.promotionRows || [])
    .filter((row) => activePromotionIds.has(row.promotion_id))
    .map((row) => ({ ...row, channel_name: promotionChannelById.get(row.promotion_id) || row.channel_name }))
  : [];
const rowsByKey = new Map(previousRows.map((row) => [`${row.channel_id}:${row.stat_date}`, row]));
for (const row of results.flatMap((result) => result.rows)) rowsByKey.set(`${row.channel_id}:${row.stat_date}`, row);
const rows = [...rowsByKey.values()].sort((a, b) => a.stat_date.localeCompare(b.stat_date) || a.channel_name.localeCompare(b.channel_name, "zh-CN"));
const promotionRowsByKey = new Map(previousPromotionRows.map((row) => [`${row.promotion_id}:${row.stat_date}`, row]));
for (const row of promotionResults.flatMap((result) => result.rows)) promotionRowsByKey.set(`${row.promotion_id}:${row.stat_date}`, row);
const promotionRows = [...promotionRowsByKey.values()].sort((a, b) => a.stat_date.localeCompare(b.stat_date) || a.promotion_name.localeCompare(b.promotion_name, "zh-CN"));
const previousChannelById = new Map((previousPayload?.channels || []).map((channel) => [channel.id, channel]));
const previousPromotionById = new Map((previousPayload?.promotions || []).map((promotion) => [promotion.id, promotion]));
const channels = results.map(({ channel }) => {
  if (channel.status === "ok") return channel;
  const previous = previousChannelById.get(channel.id);
  return previous ? {
    ...previous,
    name: channel.name,
    sourceUrl: channel.sourceUrl,
    status: "stale",
    error: channel.error,
  } : channel;
});
const promotions = promotionResults.map(({ promotion }) => {
  if (promotion.status === "ok") return promotion;
  const previous = previousPromotionById.get(promotion.id);
  return previous ? {
    ...previous,
    name: promotion.name,
    sourceUrl: promotion.sourceUrl,
    channelName: promotion.channelName,
    status: "stale",
    error: promotion.error,
  } : promotion;
});
const sourceFailures = [
  ...results.filter(({ channel }) => channel.status !== "ok").map(({ channel }) => ({ type: "channel", id: channel.id, name: channel.name, error: channel.error })),
  ...promotionResults.filter(({ promotion }) => promotion.status !== "ok").map(({ promotion }) => ({ type: "promotion", id: promotion.id, name: promotion.name, error: promotion.error })),
];
const payload = {
  fetchedAt,
  lastAttemptAt: fetchedAt,
  refreshSeconds: 300,
  accountId: ACCOUNT_ID,
  sourceWindow: "渠道与推广位近30天逐日明细 + GitHub 已保存历史 + 平台累计汇总",
  historyStart: rows[0]?.stat_date || null,
  channels,
  rows,
  promotions,
  promotionRows,
  sourceFailures,
};

if (!results.some((result) => result.channel.status === "ok") && !previousRows.length) throw new Error("All channel sources failed and no previous deployment is available");
await writeFile(outputPath, `${JSON.stringify(encrypt(payload))}\n`, { mode: 0o600 });
console.log(JSON.stringify({ outputPath, fetchedAt, channels: payload.channels.length, promotions: payload.promotions.length, promotionAdditionsAdded, ownerOverrideMatches, ok: results.filter(({ channel }) => channel.status === "ok").length + promotionResults.filter(({ promotion }) => promotion.status === "ok").length, failedSources: sourceFailures.length, rows: rows.length, promotionRows: promotionRows.length }));
