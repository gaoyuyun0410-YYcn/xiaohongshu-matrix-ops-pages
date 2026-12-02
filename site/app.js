const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const periods = [
  { k: "today", l: "今日" },
  { k: "yesterday", l: "昨日" },
  { k: "7d", l: "近7天" },
  { k: "30d", l: "近30天" },
  { k: "month", l: "本月" },
  { k: "lastMonth", l: "上月" },
  { k: "all", l: "累计" },
];
const metricNames = { orders: "订单", gmv: "成交", commission: "佣金" };
const periodNames = Object.fromEntries(periods.map((period) => [period.k, period.l]));
const money = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY", maximumFractionDigits: 2 });
const num = new Intl.NumberFormat("zh-CN");
const REMEMBERED_LOGIN_KEY = "xhs-matrix-login-v1";
const DEVICE_DB_NAME = "xhs-matrix-device-v1";
const DEVICE_KEY_ID = "dashboard-login";
const REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;
let state = {
  data: null,
  password: "",
  period: "7d",
  metric: "orders",
  selectedChannels: new Set(),
  selectedPromotions: new Set(),
  trendChannel: "all",
  rankingDimension: "channel",
  capabilitySort: "orders",
  capabilityDesc: true,
  query: "",
  sort: "stat_date",
  desc: true,
};

const b64 = (value) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
const toB64 = (value) => btoa(String.fromCharCode(...new Uint8Array(value)));
const iso = (date) => date.toISOString().slice(0, 10);
const parseDate = (value) => new Date(`${value}T00:00:00Z`);
const addDays = (value, days) => {
  const date = parseDate(value);
  date.setUTCDate(date.getUTCDate() + days);
  return iso(date);
};
const sum = (rows, key) => rows.reduce((total, row) => total + Number(row[key] || 0), 0);
const escapeHtml = (value) => String(value).replace(/[&<>'"]/g, (character) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  "'": "&#39;",
  '"': "&quot;",
}[character]));
const normalizeData = (data) => ({ ...data, promotions: data.promotions || [], promotionRows: data.promotionRows || [] });
const formatMetric = (value, metric = state.metric) => {
  if (value == null) return "暂无记录";
  return metric === "orders" ? `${num.format(value)} 单` : money.format(value);
};

function sourceTotal(total = {}) {
  return {
    orders: Number(total.valid_num),
    commission: Number(total.estimate_valid_amount),
    gmv: Number(total.valid_amount),
    orders30d: Number(total.days_valid_num),
    commission30d: Number(total.days_estimate_valid_amount),
    gmv30d: Number(total.days_valid_amount),
  };
}

async function fetchUpstream(kind, item, accountId, fetchedAt) {
  const endpoint = new URL("https://alliance.yunzhanxinxi.com/promotion/statistics");
  endpoint.searchParams.set("accountsid", accountId);
  endpoint.searchParams.set(kind === "channel" ? "channelid" : "promotionid", item.id);
  try {
    const response = await fetch(endpoint, {
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (payload?.code !== 200 || !payload?.data) throw new Error(`source code ${payload?.code ?? "unknown"}`);
    const sourceRows = Array.isArray(payload.data.statistics_list) ? payload.data.statistics_list : [];
    const itemName = kind === "promotion" ? String(payload.data.valuesName || item.name).trim() : item.name;
    const updatedItem = {
      ...item,
      name: itemName,
      status: "ok",
      error: null,
      total: sourceTotal(payload.data.statistics_total),
      sourceRowCount: sourceRows.length,
    };
    const rows = sourceRows.map((row) => kind === "channel" ? {
      channel_id: item.id,
      channel_name: item.name,
      stat_date: row.statistics_date,
      orders: Number(row.valid_num),
      commission: Number(row.estimate_valid_amount),
      gmv: Number(row.valid_amount),
      observed_at: fetchedAt,
    } : {
      promotion_id: item.id,
      promotion_name: itemName,
      channel_name: item.channelName,
      stat_date: row.statistics_date,
      orders: Number(row.valid_num),
      commission: Number(row.estimate_valid_amount),
      gmv: Number(row.valid_amount),
      observed_at: fetchedAt,
    });
    return { ok: true, item: updatedItem, rows };
  } catch (error) {
    return { ok: false, item, rows: [], error: error instanceof Error ? error.message : "unknown" };
  }
}

async function fetchInBatches(kind, items, accountId, fetchedAt, batchSize) {
  const results = [];
  for (let index = 0; index < items.length; index += batchSize) {
    results.push(...await Promise.all(items.slice(index, index + batchSize).map((item) => fetchUpstream(kind, item, accountId, fetchedAt))));
  }
  return results;
}

function mergeHistory(previousRows, incomingRows, keyFor) {
  const rowsByKey = new Map(previousRows.map((row) => [keyFor(row), row]));
  for (const row of incomingRows) rowsByKey.set(keyFor(row), row);
  return [...rowsByKey.values()].sort((left, right) => left.stat_date.localeCompare(right.stat_date));
}

async function fetchLiveData(data) {
  if (!data.accountId) throw new Error("当前数据版本不支持浏览器实时刷新");
  const fetchedAt = new Date().toISOString();
  const channelResults = await fetchInBatches("channel", data.channels, data.accountId, fetchedAt, 3);
  const promotionResults = await fetchInBatches("promotion", data.promotions, data.accountId, fetchedAt, 6);
  const successfulChannels = channelResults.filter((result) => result.ok);
  if (!successfulChannels.length) throw new Error("实时数据源暂时不可用");
  const channelById = new Map(channelResults.filter((result) => result.ok).map((result) => [result.item.id, result.item]));
  const promotionById = new Map(promotionResults.filter((result) => result.ok).map((result) => [result.item.id, result.item]));
  const rows = mergeHistory(data.rows, successfulChannels.flatMap((result) => result.rows), (row) => `${row.channel_id}:${row.stat_date}`);
  const promotionRows = mergeHistory(data.promotionRows, promotionResults.filter((result) => result.ok).flatMap((result) => result.rows), (row) => `${row.promotion_id}:${row.stat_date}`);
  return normalizeData({
    ...data,
    fetchedAt,
    rows,
    promotionRows,
    channels: data.channels.map((channel) => channelById.get(channel.id) || channel),
    promotions: data.promotions.map((promotion) => promotionById.get(promotion.id) || promotion),
    liveSource: true,
    liveFailures: channelResults.filter((result) => !result.ok).length + promotionResults.filter((result) => !result.ok).length,
  });
}

async function decryptEnvelope(envelope, password) {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: b64(envelope.salt), iterations: envelope.iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(envelope.iv) }, key, b64(envelope.ciphertext));
  return JSON.parse(new TextDecoder().decode(clear));
}

async function fetchData(password) {
  if (location.protocol === "file:" && window.__DASHBOARD_ENVELOPE__) return decryptEnvelope(window.__DASHBOARD_ENVELOPE__, password);
  const response = await fetch(`./data.enc.json?t=${Date.now()}`, { cache: "no-store" });
  if (!response.ok) throw new Error("数据文件尚未生成");
  return decryptEnvelope(await response.json(), password);
}

function openDeviceDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DEVICE_DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getDeviceKey() {
  const db = await openDeviceDb();
  const existing = await new Promise((resolve, reject) => {
    const request = db.transaction("keys", "readonly").objectStore("keys").get(DEVICE_KEY_ID);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  if (existing) {
    db.close();
    return existing;
  }
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await new Promise((resolve, reject) => {
    const transaction = db.transaction("keys", "readwrite");
    transaction.objectStore("keys").put(key, DEVICE_KEY_ID);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
  db.close();
  return key;
}

async function rememberPassword(password) {
  if (location.protocol === "file:") return;
  try {
    const key = await getDeviceKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(password));
    localStorage.setItem(REMEMBERED_LOGIN_KEY, JSON.stringify({
      iv: toB64(iv),
      ciphertext: toB64(ciphertext),
      expiresAt: Date.now() + REMEMBER_MS,
    }));
  } catch {
    forgetPassword();
  }
}

function forgetPassword() {
  localStorage.removeItem(REMEMBERED_LOGIN_KEY);
}

async function readRememberedPassword() {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(REMEMBERED_LOGIN_KEY) || "null");
  } catch {
    forgetPassword();
    return null;
  }
  if (!saved || !saved.iv || !saved.ciphertext || Number(saved.expiresAt) <= Date.now()) {
    forgetPassword();
    return null;
  }
  try {
    const key = await getDeviceKey();
    const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(saved.iv) }, key, b64(saved.ciphertext));
    return new TextDecoder().decode(clear);
  } catch {
    forgetPassword();
    return null;
  }
}

async function unlockDashboard(password, { remember = false } = {}) {
  const error = $("#login-error");
  error.hidden = true;
  state.data = normalizeData(await fetchData(password));
  state.password = password;
  state.selectedChannels = new Set(state.data.channels.map((channel) => channel.id));
  state.selectedPromotions = new Set(state.data.promotions.map((promotion) => promotion.id));
  if (remember) await rememberPassword(password);
  else forgetPassword();
  $("#login").hidden = true;
  $("#dashboard").hidden = false;
  initialize();
  render();
  refresh({ silent: true });
}

async function login(event) {
  event.preventDefault();
  const error = $("#login-error");
  const button = $("#login-form .primary");
  button.disabled = true;
  button.textContent = "验证中…";
  try {
    await unlockDashboard($("#password").value, { remember: $("#remember-login").checked });
  } catch (loginError) {
    error.textContent = loginError.message.includes("decrypt") || loginError.name === "OperationError"
      ? "密码不正确，或数据正在更新，请稍后重试。"
      : loginError.message;
    error.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = "进入看板";
  }
}

function rangeFor(period, anchor, first) {
  const current = parseDate(anchor);
  if (period === "today") return [anchor, anchor];
  if (period === "yesterday") {
    const date = addDays(anchor, -1);
    return [date, date];
  }
  if (period === "7d") return [addDays(anchor, -6), anchor];
  if (period === "30d") return [addDays(anchor, -29), anchor];
  if (period === "month") return [`${anchor.slice(0, 7)}-01`, anchor];
  if (period === "lastMonth") {
    return [
      iso(new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - 1, 1))),
      iso(new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), 0))),
    ];
  }
  return [first || addDays(anchor, -29), anchor];
}

function initialize() {
  const hasPromotions = state.data.promotions.length > 0;
  $("#periods").innerHTML = periods.map((period) => `<button data-period="${period.k}">${period.l}</button>`).join("");
  $("#metric-tabs").innerHTML = Object.entries(metricNames).map(([key, label]) => `<button data-metric="${key}">${label}</button>`).join("");
  $("#channel-menu").innerHTML = `
    <div class="menu-actions"><button data-all="1">全选</button><button data-none="1">清空</button></div>
    ${state.data.channels.map((channel) => `
      <label>
        <input type="checkbox" value="${channel.id}" checked>
        <span>${escapeHtml(channel.name)}</span>
        <small class="${channel.sourceRowCount ? "" : "missing"}">${channel.sourceRowCount ? "已接入" : "缺明细"}</small>
      </label>
    `).join("")}`;
  $("#promotion-menu").innerHTML = hasPromotions ? `
    <div class="menu-actions"><button data-all="1">全选</button><button data-none="1">清空</button></div>
    ${state.data.promotions.map((promotion) => `
      <label>
        <input type="checkbox" value="${promotion.id}" checked>
        <span class="promotion-identity">
          <b>${escapeHtml(promotion.name)}</b>
          <em>渠道 · ${escapeHtml(promotion.channelName || "待归属")}</em>
        </span>
        <small class="${promotion.sourceRowCount ? "" : "missing"}">${promotion.sourceRowCount ? "已接入" : "累计 0"}</small>
      </label>
    `).join("")}` : '<div class="empty">新推广位来源未提供</div>';
  const promotionRankButton = $("#ranking-dimension [data-dimension=promotion]");
  promotionRankButton.disabled = !hasPromotions;
  promotionRankButton.title = hasPromotions ? "" : "新推广位来源未提供";
  if (!hasPromotions) state.rankingDimension = "channel";
  $("#sources").innerHTML = "<b>数据来源</b>" + state.data.channels.map((channel) => `<a href="${channel.sourceUrl}" target="_blank" rel="noreferrer">${escapeHtml(channel.name)}</a>`).join("");

  $("#periods").onclick = (event) => {
    const period = event.target.dataset.period;
    if (period) {
      state.period = period;
      render();
    }
  };
  $("#metric-tabs").onclick = (event) => {
    const metric = event.target.dataset.metric;
    if (metric) {
      state.metric = metric;
      render();
    }
  };
  $("#ranking-dimension").onclick = (event) => {
    const dimension = event.target.dataset.dimension;
    if (dimension && !event.target.disabled) {
      state.rankingDimension = dimension;
      renderRanking(context());
      syncActiveControls();
    }
  };
  $("#capability-sort").onclick = (event) => {
    const field = event.target.dataset.capabilitySort;
    if (!field) return;
    if (state.capabilitySort === field) state.capabilityDesc = !state.capabilityDesc;
    else {
      state.capabilitySort = field;
      state.capabilityDesc = field !== "volatility";
    }
    renderCapability(context());
    syncActiveControls();
  };
  $("#channel-menu").onclick = (event) => {
    if (event.target.dataset.all) {
      state.selectedChannels = new Set(state.data.channels.map((channel) => channel.id));
      $$("#channel-menu input").forEach((input) => { input.checked = true; });
      render();
    }
    if (event.target.dataset.none) {
      state.selectedChannels.clear();
      $$("#channel-menu input").forEach((input) => { input.checked = false; });
      render();
    }
  };
  $("#channel-menu").onchange = (event) => {
    if (event.target.matches("input")) {
      event.target.checked ? state.selectedChannels.add(event.target.value) : state.selectedChannels.delete(event.target.value);
      render();
    }
  };
  $("#promotion-menu").onclick = (event) => {
    if (event.target.dataset.all) {
      state.selectedPromotions = new Set(state.data.promotions.map((promotion) => promotion.id));
      $$("#promotion-menu input").forEach((input) => { input.checked = true; });
      render();
    }
    if (event.target.dataset.none) {
      state.selectedPromotions.clear();
      state.rankingDimension = "promotion";
      $$("#promotion-menu input").forEach((input) => { input.checked = false; });
      render();
    }
  };
  $("#promotion-menu").onchange = (event) => {
    if (event.target.matches("input")) {
      event.target.checked ? state.selectedPromotions.add(event.target.value) : state.selectedPromotions.delete(event.target.value);
      if (state.selectedPromotions.size !== state.data.promotions.length) state.rankingDimension = "promotion";
      render();
    }
  };
  $("#trend-channel").onchange = (event) => {
    state.trendChannel = event.target.value;
    renderChart(context());
  };
  $("#channel-trends").onclick = (event) => {
    const card = event.target.closest("[data-channel]");
    if (!card) return;
    state.trendChannel = card.dataset.channel;
    syncTrendOptions();
    renderChart(context());
    $(".trend").scrollIntoView({ behavior: "smooth", block: "center" });
  };
  $("#capability-body").onclick = (event) => {
    const row = event.target.closest("[data-channel]");
    if (!row) return;
    state.trendChannel = row.dataset.channel;
    syncTrendOptions();
    renderChart(context());
    $(".trend").scrollIntoView({ behavior: "smooth", block: "center" });
  };
  $("#search").oninput = (event) => {
    state.query = event.target.value;
    renderTable();
  };
  $$("th[data-sort]").forEach((header) => {
    header.onclick = () => {
      const field = header.dataset.sort;
      if (state.sort === field) state.desc = !state.desc;
      else {
        state.sort = field;
        state.desc = true;
      }
      renderTable();
    };
  });
}

function context() {
  const data = state.data;
  const anchor = data.rows.reduce((latest, row) => row.stat_date > latest ? row.stat_date : latest, "")
    || new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
  const [start, end] = rangeFor(state.period, anchor, data.historyStart);
  const channelRows = data.rows.filter((row) => state.selectedChannels.has(row.channel_id) && row.stat_date >= start && row.stat_date <= end);
  const promotions = data.promotions.filter((promotion) => state.selectedPromotions.has(promotion.id));
  const promotionIds = new Set(promotions.map((promotion) => promotion.id));
  const promotionRows = data.promotionRows.filter((row) => promotionIds.has(row.promotion_id) && row.stat_date >= start && row.stat_date <= end);
  const promotionSlice = promotions.length !== data.promotions.length;
  const selectedChannelRows = data.rows.filter((row) => state.selectedChannels.has(row.channel_id));
  const allSelectedPromotionRows = data.promotionRows.filter((row) => promotionIds.has(row.promotion_id));
  const analysisRows = promotionSlice ? normalizePromotionRows(allSelectedPromotionRows) : selectedChannelRows;
  const rows = promotionSlice ? normalizePromotionRows(promotionRows) : channelRows;
  const days = Math.max(1, Math.round((parseDate(end) - parseDate(start)) / 86400000) + 1);
  return { data, anchor, start, end, rows, channelRows, promotions, promotionRows, analysisRows, channelAnalysisRows: selectedChannelRows, promotionSlice, days };
}

function normalizePromotionRows(rows) {
  return rows.map((row) => ({
    channel_id: row.promotion_id,
    channel_name: row.promotion_name,
    stat_date: row.stat_date,
    orders: Number(row.orders || 0),
    commission: Number(row.commission || 0),
    gmv: Number(row.gmv || 0),
  }));
}

function syncTrendOptions() {
  const promotionSlice = state.selectedPromotions.size !== state.data.promotions.length;
  if (promotionSlice) {
    state.trendChannel = "all";
    $("#trend-channel").innerHTML = '<option value="all">已选推广位合计</option>';
    $("#trend-channel").disabled = true;
    return;
  }
  const channels = state.data.channels.filter((channel) => state.selectedChannels.has(channel.id));
  if (state.trendChannel !== "all" && !channels.some((channel) => channel.id === state.trendChannel)) state.trendChannel = "all";
  $("#trend-channel").innerHTML = `<option value="all">全部渠道合计</option>${channels.map((channel) => `<option value="${channel.id}">${escapeHtml(channel.name)}</option>`).join("")}`;
  $("#trend-channel").value = state.trendChannel;
  $("#trend-channel").disabled = false;
}

function syncActiveControls() {
  $$("#periods button").forEach((button) => button.classList.toggle("active", button.dataset.period === state.period));
  $$("#metric-tabs button").forEach((button) => button.classList.toggle("active", button.dataset.metric === state.metric));
  $$("#ranking-dimension button").forEach((button) => button.classList.toggle("active", button.dataset.dimension === state.rankingDimension));
  $$("#capability-sort button").forEach((button) => {
    const active = button.dataset.capabilitySort === state.capabilitySort;
    button.classList.toggle("active", active);
    const label = button.textContent.replace(/[↑↓]\s*$/, "");
    button.textContent = `${label}${active ? (state.capabilityDesc ? " ↓" : " ↑") : ""}`;
  });
}

function render() {
  syncTrendOptions();
  syncActiveControls();
  const current = context();
  $("#channel-summary").textContent = state.selectedChannels.size === state.data.channels.length ? `全部 ${state.data.channels.length} 个` : `已选 ${state.selectedChannels.size} 个`;
  $("#promotion-summary").textContent = state.data.promotions.length
    ? (state.selectedPromotions.size === state.data.promotions.length ? `全部 ${state.data.promotions.length} 个` : `已选 ${state.selectedPromotions.size} 个`)
    : "来源未提供";
  renderStatus(current);
  renderKpis(current);
  renderChart(current);
  renderChannelTrends(current);
  renderCapability(current);
  renderRanking(current);
  renderAlerts(current);
  renderComparison(current);
  renderTable(current);
}

function abilityRows(current) {
  const priorEnd = addDays(current.start, -1);
  const priorStart = addDays(priorEnd, -(current.days - 1));
  return current.data.channels.filter((channel) => state.selectedChannels.has(channel.id)).map((channel) => {
    const rows = current.channelAnalysisRows
      .filter((row) => row.channel_id === channel.id && row.stat_date >= current.start && row.stat_date <= current.end)
      .sort((left, right) => left.stat_date.localeCompare(right.stat_date));
    const priorRows = state.period === "all" ? [] : current.channelAnalysisRows
      .filter((row) => row.channel_id === channel.id && row.stat_date >= priorStart && row.stat_date <= priorEnd);
    const orders = rows.length ? sum(rows, "orders") : null;
    const commission = rows.length ? sum(rows, "commission") : null;
    const gmv = rows.length ? sum(rows, "gmv") : null;
    const commissionRate = gmv > 0 ? commission / gmv : null;
    const activeRate = rows.length ? rows.filter((row) => Number(row.orders) > 0).length / rows.length : null;
    const mean = rows.length ? orders / rows.length : null;
    const variance = rows.length >= 3 && mean > 0
      ? rows.reduce((total, row) => total + (Number(row.orders) - mean) ** 2, 0) / rows.length
      : null;
    const volatility = variance == null ? null : Math.sqrt(variance) / mean;
    const comparable = state.period !== "all" && rows.length === current.days && priorRows.length === current.days;
    const priorOrders = comparable ? sum(priorRows, "orders") : null;
    const growth = comparable && priorOrders > 0 ? (orders - priorOrders) / priorOrders : null;
    const growthStatus = comparable && priorOrders === 0 && orders > 0 ? "new" : comparable && priorOrders === 0 ? "flat-zero" : null;
    const latest = rows.at(-1);
    const previous = rows.at(-2);
    let recent = { label: "样本不足", tone: "muted" };
    if (latest && previous && latest.stat_date === addDays(previous.stat_date, 1)) {
      if (previous.orders === 0 && latest.orders > 0) recent = { label: "新增出单", tone: "up" };
      else if (previous.orders > 0) {
        const change = (latest.orders - previous.orders) / previous.orders;
        recent = { label: `${change >= 0 ? "+" : ""}${(change * 100).toFixed(0)}%`, tone: change > 0 ? "up" : change < 0 ? "down" : "muted" };
      } else recent = { label: "连续 0 单", tone: "muted" };
    }
    return { channel, rows, orders, commission, gmv, commissionRate, activeRate, growth, growthStatus, volatility, recent };
  });
}

function percentOrMissing(value, digits = 1, missing = "暂无记录") {
  return value == null ? missing : `${(value * 100).toFixed(digits)}%`;
}

function growthLabel(item) {
  if (item.growthStatus === "new") return '<span class="signal up">新增出单</span>';
  if (item.growthStatus === "flat-zero") return '<span class="signal muted">持平 0 单</span>';
  if (item.growth == null) return '<span class="signal missing">暂无可比</span>';
  return `<span class="signal ${item.growth > 0 ? "up" : item.growth < 0 ? "down" : "muted"}">${item.growth > 0 ? "+" : ""}${(item.growth * 100).toFixed(1)}%</span>`;
}

function renderCapability(current) {
  const items = abilityRows(current);
  const available = items.filter((item) => item.rows.length);
  const direction = state.capabilityDesc ? -1 : 1;
  items.sort((left, right) => {
    const leftValue = left[state.capabilitySort];
    const rightValue = right[state.capabilitySort];
    if (leftValue == null && rightValue == null) return left.channel.name.localeCompare(right.channel.name, "zh-CN");
    if (leftValue == null) return 1;
    if (rightValue == null) return -1;
    return (leftValue - rightValue) * direction;
  });

  const maxBy = (field, filter = () => true) => available.filter(filter).sort((a, b) => (b[field] ?? -Infinity) - (a[field] ?? -Infinity))[0];
  const minBy = (field, filter = () => true) => available.filter(filter).sort((a, b) => (a[field] ?? Infinity) - (b[field] ?? Infinity))[0];
  const orderLeader = maxBy("orders");
  const rateLeader = maxBy("commissionRate", (item) => item.commissionRate != null);
  const activeLeader = maxBy("activeRate", (item) => item.activeRate != null);
  const growthLeader = maxBy("growth", (item) => item.growth != null || item.growthStatus === "new");
  const mostVolatile = maxBy("volatility", (item) => item.volatility != null);
  const mostStable = minBy("volatility", (item) => item.volatility != null && item.orders > 0);
  const scope = state.period === "all" ? `${current.start} 至 ${current.end} 的本系统已保存历史` : `${periodNames[state.period]} · ${current.start} 至 ${current.end}`;
  $("#capability-note").textContent = `${scope}；点击渠道行可在上方查看大图趋势`;

  const highlight = (label, item, value, tone = "") => `<div class="capability-highlight ${tone}"><span>${label}</span><b>${item ? escapeHtml(item.channel.name) : "暂无记录"}</b><small>${item ? value(item) : "当前样本不足"}</small></div>`;
  $("#capability-highlights").innerHTML = [
    highlight("有效订单领先", orderLeader, (item) => `${num.format(item.orders)} 单`),
    highlight("佣金率领先", rateLeader, (item) => percentOrMissing(item.commissionRate, 2)),
    highlight("出单最持续", activeLeader, (item) => percentOrMissing(item.activeRate)),
    highlight("增长最快", growthLeader, (item) => item.growthStatus === "new" ? "前期 0 单，本期新增" : `${item.growth > 0 ? "+" : ""}${(item.growth * 100).toFixed(1)}%`, "positive"),
    highlight("相对最稳定", mostStable, (item) => `波动系数 ${item.volatility.toFixed(2)}`),
    highlight("相对波动最大", mostVolatile, (item) => `波动系数 ${item.volatility.toFixed(2)}`, "warning"),
  ].join("");

  $("#capability-body").innerHTML = items.map((item) => {
    const daily = dailySeries(item.rows, current.start, current.end);
    const volatilityText = item.volatility == null ? (item.rows.length < 3 ? "样本不足" : item.orders === 0 ? "无出单" : "暂无记录") : item.volatility.toFixed(2);
    return `<tr data-channel="${item.channel.id}" tabindex="0" title="点击查看${escapeHtml(item.channel.name)}大图趋势">
      <td><b>${escapeHtml(item.channel.name)}</b><small>${item.rows.length ? `${item.rows.length} 天明细` : "暂无明细"}</small></td>
      <td><span class="ability-spark">${miniTrendSvg(daily, "orders", `${item.channel.name}有效订单趋势`)}</span></td>
      <td>${item.orders == null ? "暂无记录" : `${num.format(item.orders)} 单`}</td>
      <td>${item.commission == null ? "暂无记录" : money.format(item.commission)}</td>
      <td>${item.gmv == null ? "暂无记录" : money.format(item.gmv)}</td>
      <td>${percentOrMissing(item.commissionRate, 2, item.rows.length && item.gmv === 0 ? "不适用" : "暂无记录")}</td>
      <td>${percentOrMissing(item.activeRate)}</td>
      <td>${growthLabel(item)}</td>
      <td><span class="volatility ${item.volatility != null && item.volatility >= 1 ? "high" : ""}">${volatilityText}</span></td>
      <td><span class="signal ${item.recent.tone}">${item.recent.label}</span></td>
    </tr>`;
  }).join("");
  $("#empty-capability").hidden = items.length > 0;
}

function miniTrendSvg(daily, metric, label) {
  const width = 320;
  const height = 92;
  const padding = { left: 4, right: 4, top: 10, bottom: 8 };
  const available = daily.map((day, index) => ({ index, value: day[metric] })).filter((item) => item.value != null);
  if (!available.length) return '<div class="mini-empty">暂无记录</div>';
  if (daily.length === 1) {
    const value = available[0].value;
    const maximum = Math.max(1, value);
    const barHeight = Math.max(3, (height - padding.top - padding.bottom) * value / maximum);
    return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(label)}"><rect class="mini-bar" x="126" y="${height - padding.bottom - barHeight}" width="68" height="${barHeight}" rx="7"/></svg>`;
  }
  const maximum = Math.max(1, ...available.map((item) => item.value));
  const x = (index) => padding.left + (width - padding.left - padding.right) * index / (daily.length - 1);
  const y = (value) => padding.top + (height - padding.top - padding.bottom) * (1 - value / maximum);
  const segments = [];
  let segment = [];
  daily.forEach((day, index) => {
    if (day[metric] == null) {
      if (segment.length) segments.push(segment);
      segment = [];
    } else segment.push({ index, value: day[metric] });
  });
  if (segment.length) segments.push(segment);
  const lines = segments.map((items) => items.length > 1 ? `<polyline points="${items.map((item) => `${x(item.index)},${y(item.value)}`).join(" ")}"/>` : "").join("");
  const points = segments.flat().map((item) => `<circle cx="${x(item.index)}" cy="${y(item.value)}" r="2.6"/>`).join("");
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(label)}">${lines}${points}</svg>`;
}

function renderChannelTrends(current) {
  const channels = current.data.channels.filter((channel) => state.selectedChannels.has(channel.id));
  $("#channel-trends-note").textContent = `${periodNames[state.period]} · 每张卡片显示每日${metricNames[state.metric]}，点击可在上方放大查看`;
  $("#channel-trends").innerHTML = channels.length ? channels.map((channel) => {
    const rows = current.channelAnalysisRows.filter((row) => row.channel_id === channel.id && row.stat_date >= current.start && row.stat_date <= current.end);
    const daily = dailySeries(rows, current.start, current.end);
    const available = daily.filter((day) => day[state.metric] != null);
    const total = available.length ? sum(available, state.metric) : null;
    const latest = [...available].reverse()[0];
    const latestLabel = latest ? `${latest.date.slice(5).replace("-", "/")} ${formatMetric(latest[state.metric])}` : "暂无逐日记录";
    return `<button class="channel-trend-card" type="button" data-channel="${channel.id}" aria-label="放大查看${escapeHtml(channel.name)}趋势">
      <span class="channel-trend-head"><b>${escapeHtml(channel.name)}</b><strong>${formatMetric(total)}</strong></span>
      <span class="channel-trend-latest">最新：${latestLabel}</span>
      <span class="mini-chart">${miniTrendSvg(daily, state.metric, `${channel.name}${metricNames[state.metric]}趋势`)}</span>
      <span class="channel-trend-range"><i>${current.start.slice(5).replace("-", "/")}</i><i>${current.end.slice(5).replace("-", "/")}</i></span>
    </button>`;
  }).join("") : '<div class="empty">请先选择渠道</div>';
}

function renderStatus(current) {
  const expected = state.selectedChannels.size * current.days;
  const coverage = expected ? current.channelRows.length / expected : 0;
  const promotionExpected = current.promotions.length * current.days;
  const promotionCoverage = promotionExpected ? current.promotionRows.length / promotionExpected : 0;
  $("#status").innerHTML = `
    <span>数据更新时间：${new Date(current.data.fetchedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}</span>
    <span>当前口径：${state.period === "all" ? "平台累计汇总（趋势为已保存历史）" : `${current.start} 至 ${current.end} · 当前筛选周期`}</span>
    <span class="${coverage === 1 ? "good" : "warn"}">渠道明细覆盖 ${Math.min(100, Math.round(coverage * 100))}%</span>
    <span class="${promotionCoverage === 1 ? "good" : "warn"}">推广位明细覆盖 ${Math.min(100, Math.round(promotionCoverage * 100))}%</span>
  `;
}

function getTotals(current) {
  if (state.period === "all") {
    if (current.promotionSlice) {
      const available = current.promotions.filter((promotion) => promotion.total);
      return available.reduce((total, promotion) => ({
        orders: total.orders + promotion.total.orders,
        commission: total.commission + promotion.total.commission,
        gmv: total.gmv + promotion.total.gmv,
        hasData: true,
      }), { orders: 0, commission: 0, gmv: 0, hasData: false });
    }
    return current.data.channels
      .filter((channel) => state.selectedChannels.has(channel.id) && channel.total)
      .reduce((total, channel) => ({
        orders: total.orders + channel.total.orders,
        commission: total.commission + channel.total.commission,
        gmv: total.gmv + channel.total.gmv,
        hasData: true,
      }), { orders: 0, commission: 0, gmv: 0, hasData: false });
  }
  return {
    orders: sum(current.rows, "orders"),
    commission: sum(current.rows, "commission"),
    gmv: sum(current.rows, "gmv"),
    hasData: current.rows.length > 0,
  };
}

function renderKpis(current) {
  const totals = getTotals(current);
  const rate = totals.gmv ? totals.commission / totals.gmv : null;
  const averageOrderValue = totals.orders ? totals.gmv / totals.orders : null;
  const averageCommissionPerOrder = totals.orders ? totals.commission / totals.orders : null;
  const priorEnd = addDays(current.start, -1);
  const priorStart = addDays(priorEnd, -(current.days - 1));
  const priorRows = current.analysisRows.filter((row) => row.stat_date >= priorStart && row.stat_date <= priorEnd);
  const prior = {
    orders: sum(priorRows, "orders"),
    commission: sum(priorRows, "commission"),
    gmv: sum(priorRows, "gmv"),
  };
  const prefix = periodNames[state.period];
  const items = [
    { label: `${prefix}有效订单`, value: totals.hasData ? `${num.format(totals.orders)} 单` : "暂无记录", key: "orders" },
    { label: `${prefix}预估佣金`, value: totals.hasData ? money.format(totals.commission) : "暂无记录", key: "commission" },
    { label: `${prefix}平均每单佣金`, value: !totals.hasData ? "暂无记录" : averageCommissionPerOrder == null ? "不适用" : money.format(averageCommissionPerOrder), help: "单均佣金＝预估佣金 ÷ 有效订单数" },
    { label: `${prefix}有效成交金额`, value: totals.hasData ? money.format(totals.gmv) : "暂无记录", key: "gmv" },
    { label: `${prefix}平均每单成交金额`, value: !totals.hasData ? "暂无记录" : averageOrderValue == null ? "不适用" : money.format(averageOrderValue), help: "客单价＝有效成交金额 ÷ 有效订单数" },
    { label: `${prefix}佣金率`, value: !totals.hasData ? "暂无记录" : rate == null ? "不适用" : `${(rate * 100).toFixed(2)}%`, help: current.promotionSlice ? "已选推广位：预估佣金 ÷ 有效成交金额" : "预估佣金 ÷ 有效成交金额" },
  ];
  $("#kpis").innerHTML = items.map((item) => {
    let foot = item.help || "平台累计";
    if (!item.help && state.period !== "all" && totals.hasData) {
      const previous = prior[item.key];
      foot = previous
        ? `<span class="${totals[item.key] >= previous ? "delta-up" : "delta-down"}">${totals[item.key] >= previous ? "↑" : "↓"} ${Math.abs((totals[item.key] - previous) / previous * 100).toFixed(1)}%</span> · 较前 ${current.days} 天`
        : `较前 ${current.days} 天暂无可比数据`;
    }
    if (!item.help && current.promotionSlice) foot = totals.hasData ? `已按 ${current.promotions.length} 个推广位筛选` : "已选推广位暂无记录";
    return `<article class="kpi"><span>${item.label}</span><strong>${item.value}</strong><small>${foot}</small></article>`;
  }).join("");
}

function dailySeries(rows, start, end) {
  const byDate = new Map();
  for (const row of rows) {
    const aggregate = byDate.get(row.stat_date) || { date: row.stat_date, orders: 0, commission: 0, gmv: 0, records: 0 };
    aggregate.orders += Number(row.orders || 0);
    aggregate.commission += Number(row.commission || 0);
    aggregate.gmv += Number(row.gmv || 0);
    aggregate.records += 1;
    byDate.set(row.stat_date, aggregate);
  }
  const result = [];
  for (let date = start; date <= end; date = addDays(date, 1)) {
    result.push(byDate.get(date) || { date, orders: null, commission: null, gmv: null, records: 0 });
  }
  return result;
}

function renderChart(current) {
  const channel = state.trendChannel === "all" ? null : current.data.channels.find((item) => item.id === state.trendChannel);
  const sourceRows = state.trendChannel === "all" ? current.rows : current.rows.filter((row) => row.channel_id === state.trendChannel);
  const daily = dailySeries(sourceRows, current.start, current.end);
  const available = daily.filter((day) => day[state.metric] != null);
  const subject = current.promotionSlice ? "已选推广位" : channel ? channel.name : "全部已选渠道";
  const sliceLabel = current.promotionSlice ? ` · ${current.promotions.length} 个推广位` : "";
  $("#trend-note").textContent = available.length < current.days
    ? `${subject}存在缺失日期；缺失值保留为“暂无记录”`
    : `${subject}${sliceLabel} · ${periodNames[state.period]}每日${metricNames[state.metric]}`;
  $("#trend-values").innerHTML = daily.map((day) => `
    <div class="trend-value ${day[state.metric] == null ? "missing" : ""}">
      <span>${day.date.slice(5).replace("-", "/")}</span>
      <b>${formatMetric(day[state.metric])}</b>
    </div>
  `).join("");
  if (!available.length) {
    $("#chart").innerHTML = '<div class="empty trend-empty">当前渠道在该时间范围暂无逐日记录</div>';
    return;
  }

  const width = 760;
  const height = 280;
  const padding = { left: 52, right: 18, top: 28, bottom: 34 };
  const values = available.map((day) => day[state.metric]);
  const maximum = Math.max(1, ...values);
  const x = (index) => padding.left + (width - padding.left - padding.right) * (daily.length === 1 ? 0.5 : index / (daily.length - 1));
  const y = (value) => padding.top + (height - padding.top - padding.bottom) * (1 - value / maximum);
  let grid = "";
  for (let index = 0; index < 5; index += 1) {
    const lineY = padding.top + (height - padding.top - padding.bottom) * index / 4;
    const value = maximum * (1 - index / 4);
    grid += `<line class="grid" x1="${padding.left}" y1="${lineY}" x2="${width - padding.right}" y2="${lineY}"/><text x="2" y="${lineY + 4}">${state.metric === "orders" ? Math.round(value) : Math.round(value)}</text>`;
  }
  const labels = daily.map((day, index) => {
    if (index % Math.max(1, Math.ceil(daily.length / 7)) !== 0 && index !== daily.length - 1) return "";
    return `<text text-anchor="middle" x="${x(index)}" y="${height - 6}">${Number(day.date.slice(5, 7))}/${Number(day.date.slice(8, 10))}</text>`;
  }).join("");

  if (daily.length === 1) {
    const value = daily[0][state.metric];
    const rawBarY = y(value);
    const barHeight = Math.max(3, height - padding.bottom - rawBarY);
    const barY = height - padding.bottom - barHeight;
    $("#chart").innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(subject)}${metricNames[state.metric]}每日趋势">${grid}<rect class="single-bar" x="${width / 2 - 44}" y="${barY}" width="88" height="${barHeight}" rx="10"/><text class="value-label" text-anchor="middle" x="${width / 2}" y="${Math.max(18, barY - 10)}">${formatMetric(value)}</text>${labels}</svg>`;
    return;
  }

  const segments = [];
  let segment = [];
  daily.forEach((day, index) => {
    if (day[state.metric] == null) {
      if (segment.length) segments.push(segment);
      segment = [];
    } else {
      segment.push({ index, day });
    }
  });
  if (segment.length) segments.push(segment);
  const lines = segments.map((items) => {
    if (items.length === 1) return "";
    return `<polyline class="line" points="${items.map(({ index, day }) => `${x(index)},${y(day[state.metric])}`).join(" ")}"/>`;
  }).join("");
  const points = segments.flat().map(({ index, day }) => `<circle class="point" cx="${x(index)}" cy="${y(day[state.metric])}" r="4"/>`).join("");
  const valueLabels = daily.length <= 14 ? segments.flat().map(({ index, day }) => `<text class="value-label" text-anchor="middle" x="${x(index)}" y="${Math.max(16, y(day[state.metric]) - 10)}">${state.metric === "orders" ? num.format(day[state.metric]) : money.format(day[state.metric])}</text>`).join("") : "";
  $("#chart").innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(subject)}${metricNames[state.metric]}每日趋势">${grid}${lines}${points}${valueLabels}${labels}</svg>`;
}

function renderRanking(current) {
  const isPromotion = state.rankingDimension === "promotion";
  const list = isPromotion
    ? current.promotions.map((promotion) => {
      const rows = current.promotionRows.filter((row) => row.promotion_id === promotion.id);
      const value = state.period === "all" ? (promotion.total?.[state.metric] ?? null) : (rows.length ? sum(rows, state.metric) : null);
      return { id: promotion.id, name: promotion.name, parent: `渠道 · ${promotion.channelName || "待归属"}`, value };
    })
    : current.data.channels.filter((channel) => state.selectedChannels.has(channel.id)).map((channel) => {
      const rows = current.channelRows.filter((row) => row.channel_id === channel.id);
      const value = state.period === "all" ? (channel.total?.[state.metric] ?? null) : (rows.length ? sum(rows, state.metric) : null);
      return { id: channel.id, name: channel.name, parent: null, value };
    });
  list.sort((left, right) => (right.value ?? -1) - (left.value ?? -1));
  const maximum = Math.max(1, ...list.map((item) => item.value || 0));
  $("#ranking-title").textContent = `${isPromotion ? "推广位" : "渠道"}表现排名`;
  $("#ranking-note").textContent = `${periodNames[state.period]} · 按${metricNames[state.metric]}从高到低`;
  $("#ranking").innerHTML = list.length ? list.map((item, index) => `
    <div class="rank">
      <i>${index + 1}</i>
      <div class="rank-main">
        <div class="rank-label">
          <b>${escapeHtml(item.name)}${item.parent ? `<em>${escapeHtml(item.parent)}</em>` : ""}</b>
          <span>${formatMetric(item.value)}</span>
        </div>
        <div class="bar"><i style="width:${item.value == null ? 0 : Math.max(item.value === 0 ? 0 : 2, item.value / maximum * 100)}%"></i></div>
      </div>
    </div>
  `).join("") : '<div class="empty">当前筛选范围暂无记录</div>';
}

function findPrevious(rows, row) {
  return rows.find((item) => item.channel_id === row.channel_id && item.stat_date === addDays(row.stat_date, -1));
}

function tagFor(rows, row) {
  const previous = findPrevious(rows, row);
  if (row.orders > 0 && previous?.orders === 0) return ["新增出单", "up"];
  if (previous && previous.orders >= 2 && row.orders <= previous.orders * 0.5) return ["明显回落", "down"];
  if (previous && row.orders >= Math.max(3, previous.orders * 2)) return ["明显放量", "up"];
  return ["—", "muted"];
}

function renderAlerts(current) {
  const list = [];
  for (const channel of current.data.channels.filter((item) => state.selectedChannels.has(item.id))) {
    const rows = current.channelAnalysisRows.filter((row) => row.channel_id === channel.id).sort((left, right) => right.stat_date.localeCompare(left.stat_date));
    const currentRow = rows.find((row) => row.stat_date === current.anchor);
    const previousRow = rows.find((row) => row.stat_date === addDays(current.anchor, -1));
    if (!rows.length) list.push({ tone: "missing", title: `${channel.name}：逐日明细缺失`, detail: "源站未返回逐日行，未按真实 0 处理。" });
    else if (currentRow && previousRow && currentRow.orders > 0 && previousRow.orders === 0) list.push({ tone: "up", title: `${channel.name}：新增出单`, detail: `今日 ${currentRow.orders} 单，昨日为 0 单。` });
    else if (currentRow && previousRow && previousRow.orders >= 2 && currentRow.orders <= previousRow.orders * 0.5) list.push({ tone: "down", title: `${channel.name}：明显回落`, detail: `订单从 ${previousRow.orders} 单降至 ${currentRow.orders} 单。` });
    else if (currentRow && previousRow && currentRow.orders >= Math.max(3, previousRow.orders * 2)) list.push({ tone: "up", title: `${channel.name}：明显放量`, detail: `订单从 ${previousRow.orders} 单升至 ${currentRow.orders} 单。` });
  }
  $("#alerts").innerHTML = list.length
    ? list.slice(0, 6).map((item) => `<div class="alert ${item.tone}"><b>${escapeHtml(item.title)}</b><p>${escapeHtml(item.detail)}</p></div>`).join("")
    : '<div class="empty">当前渠道暂无明显异常</div>';
}

function renderComparison(current) {
  const weekday = current.rows.filter((row) => {
    const day = parseDate(row.stat_date).getUTCDay();
    return day > 0 && day < 6;
  });
  const weekend = current.rows.filter((row) => {
    const day = parseDate(row.stat_date).getUTCDay();
    return day === 0 || day === 6;
  });
  const average = (rows) => {
    const days = new Set(rows.map((row) => row.stat_date)).size;
    return days ? sum(rows, "orders") / days : null;
  };
  const weekdayAverage = average(weekday);
  const weekendAverage = average(weekend);
  $("#comparison").innerHTML = `
    <div class="comparison">
      <div><span>工作日平均订单</span><b>${weekdayAverage == null ? "暂无记录" : `${weekdayAverage.toFixed(1)} 单/日`}</b></div>
      <div><span>周末平均订单</span><b>${weekendAverage == null ? "暂无记录" : `${weekendAverage.toFixed(1)} 单/日`}</b></div>
      <p>${weekdayAverage != null && weekendAverage != null ? `当前筛选中，${weekdayAverage >= weekendAverage ? "工作日" : "周末"}日均订单更高。` : "需同时覆盖工作日与周末后才能比较。"}</p>
    </div>
  `;
}

function renderTable(current = context()) {
  const dimensionLabel = current.promotionSlice ? "推广位" : "渠道";
  $("#detail-title").textContent = `日期 × ${dimensionLabel}明细`;
  $("#detail-dimension").textContent = dimensionLabel;
  $("#search").placeholder = `搜索${dimensionLabel}`;
  const rows = [...current.rows]
    .filter((row) => row.channel_name.includes(state.query.trim()))
    .sort((left, right) => {
      const result = state.sort === "stat_date"
        ? left.stat_date.localeCompare(right.stat_date)
        : Number(left[state.sort]) - Number(right[state.sort]);
      return state.desc ? -result : result;
    });
  $("#detail-body").innerHTML = rows.map((row) => {
    const [tag, tone] = tagFor(current.analysisRows, row);
    return `
      <tr>
        <td>${row.stat_date}</td><td><b>${escapeHtml(row.channel_name)}</b></td>
        <td>${num.format(row.orders)}</td><td>${money.format(row.commission)}</td><td>${money.format(row.gmv)}</td>
        <td>${row.gmv ? `${(row.commission / row.gmv * 100).toFixed(2)}%` : "不适用"}</td>
        <td><span class="tag ${tone}">${tag}</span></td>
      </tr>
    `;
  }).join("");
  $("#empty-detail").hidden = rows.length > 0;
  $$("th[data-sort]").forEach((header) => {
    header.textContent = header.dataset.sort === "stat_date"
      ? `日期${state.sort === "stat_date" ? (state.desc ? " ↓" : " ↑") : ""}`
      : ({ orders: "订单", commission: "预估佣金", gmv: "成交金额" }[header.dataset.sort] + (state.sort === header.dataset.sort ? (state.desc ? " ↓" : " ↑") : ""));
  });
}

async function refresh({ silent = false } = {}) {
  if (!state.password || state.refreshing) return;
  state.refreshing = true;
  const button = $("#refresh");
  button.disabled = true;
  button.textContent = "…";
  $(".live").innerHTML = "<i></i> 正在获取源数据";
  try {
    const next = await fetchLiveData(state.data);
    state.data = next;
    state.selectedChannels = new Set([...state.selectedChannels].filter((id) => next.channels.some((channel) => channel.id === id)));
    state.selectedPromotions = new Set([...state.selectedPromotions].filter((id) => next.promotions.some((promotion) => promotion.id === id)));
    render();
    const time = new Date(next.fetchedAt).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false, hour: "2-digit", minute: "2-digit" });
    $(".live").innerHTML = `<i></i> ${next.liveFailures ? `已更新，${next.liveFailures} 个来源暂不可用` : `实时更新于 ${time}`}`;
  } catch (liveError) {
    try {
      const snapshot = normalizeData(await fetchData(state.password));
      if (snapshot.fetchedAt > state.data.fetchedAt) state.data = snapshot;
      render();
      $(".live").innerHTML = `<i></i> 实时连接失败，显示最近快照`;
    } catch {
      $("#dashboard").hidden = true;
      $("#login").hidden = false;
      $("#login-error").textContent = "密码或数据版本已更新，请重新登录。";
      $("#login-error").hidden = false;
      state.password = "";
      forgetPassword();
    }
    if (!silent) console.warn(liveError);
  } finally {
    state.refreshing = false;
    button.disabled = false;
    button.textContent = "↻";
  }
}

$("#login-form").addEventListener("submit", login);
$("#show-password").onclick = () => {
  const input = $("#password");
  input.type = input.type === "password" ? "text" : "password";
  $("#show-password").textContent = input.type === "password" ? "显示" : "隐藏";
};
$("#refresh").onclick = () => refresh();
$("#logout").onclick = () => {
  forgetPassword();
  state.password = "";
  state.data = null;
  $("#password").value = "";
  $("#dashboard").hidden = true;
  $("#login").hidden = false;
};
setInterval(() => { if (state.password) refresh(); }, 300_000);
if (location.protocol === "file:") $(".live").innerHTML = "<i></i> 本地加密快照";

async function restoreLogin() {
  if (location.protocol === "file:") return;
  const password = await readRememberedPassword();
  if (!password) return;
  const button = $("#login-form .primary");
  button.disabled = true;
  button.textContent = "正在恢复登录…";
  try {
    await unlockDashboard(password, { remember: true });
  } catch {
    forgetPassword();
    $("#login-error").textContent = "免登录状态已失效，请重新输入密码。";
    $("#login-error").hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = "进入看板";
  }
}

restoreLogin();
