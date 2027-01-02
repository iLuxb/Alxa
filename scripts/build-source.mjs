#!/usr/bin/env node
// 根据 source-config.json 重建官方源 source.json（Node >= 18，无依赖）。
// - repos：逐仓库拉 GitHub repo + releases，选带 .ipa 的正式版构建条目；
//   旧 source.json 中同仓库条目的真值字段（bundleIdentifier/截图等）优先保留；
//   应用名以 IPA Info.plist 的 CFBundleDisplayName/CFBundleName 为准（仓库名
//   与真实应用名常不一致），按版本缓存于 icons/app-names.json 不重复下载。
// - curated：拉外部源 feed，按 bundleIdentifier 整条纳入精选引用。
// - 安全：单仓库/单精选失败时保留旧条目；应用数缩水过多或 Alxa 缺失时
//   整轮放弃（exit 1，不写文件）；内容无变化时不写文件。
// 用法：node scripts/build-source.mjs [--config 路径] [--source 路径] [--out 路径]
// 环境变量：GITHUB_TOKEN 可选（Actions 中传 secrets.GITHUB_TOKEN 提高限额）。

import { readFile, writeFile, mkdir, readdir, unlink } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? path.resolve(args[i + 1]) : fallback;
}
const configPath = argValue("--config", path.join(rootDir, "source-config.json"));
const sourcePath = argValue("--source", path.join(rootDir, "source.json"));
const outPath = argValue("--out", sourcePath);

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const ALTBRIDGE_REPO = "iluxb/alxa";
// AltBridge 只保留最新一个 Release，旧版链接随删版失效；自身条目改用
// latest 永久链接，源版本号短暂滞后时下载也永远指向最新版、不会 404。
const ALTBRIDGE_DOWNLOAD_URL =
  "https://github.com/iLuxb/Alxa/releases/latest/download/Alxa.ipa";
// 官方源 website 强制官网：手机旧版本地发布会把 config.website 覆盖回
// GitHub 仓库地址（2026-12-23 实测回归），构建时守卫，不依赖 config。
const OFFICIAL_WEBSITE = "https://alxa-store.pages.dev";

// AltBridge 自身：只保留最新版条目，downloadURL 换永久链接；
// sha256 随版本变化、滞后时会与实际下载不符，故去掉。
function pinAltBridgeVersions(versions) {
  const latest = versions?.[0];
  if (!latest) return versions;
  const { sha256, ...rest } = latest;
  return [{ ...rest, downloadURL: ALTBRIDGE_DOWNLOAD_URL }];
}
const VERSION_DESC_MAX = 4000;

// ---------- 工具 ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function truncate(text, max) {
  const s = String(text ?? "").trim();
  const chars = [...s];
  return chars.length > max ? chars.slice(0, max).join("").trimEnd() + "…" : s;
}

function normalizeTint(value, fallback = "1F6FEB") {
  const s = String(value ?? "").trim().replace(/^#/, "");
  return /^[0-9a-fA-F]{6}$/.test(s) ? s.toUpperCase() : fallback;
}

const CATEGORIES = new Set([
  "developer", "entertainment", "games", "lifestyle", "other",
  "photo-video", "productivity", "social", "utilities",
]);
function normalizeCategory(value, fallback = "developer") {
  let s = String(value ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
  const aliases = {
    game: "games", utility: "utilities", "photo-&-video": "photo-video",
    photography: "photo-video", "social-networking": "social",
  };
  s = aliases[s] ?? s;
  return CATEGORIES.has(s) ? s : fallback;
}

function normalizePermissions(value) {
  const base = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    ...base,
    entitlements: Array.isArray(base.entitlements) ? base.entitlements : [],
    privacy:
      base.privacy && typeof base.privacy === "object" && !Array.isArray(base.privacy)
        ? base.privacy
        : {},
  };
}

// 从 screenshots（字符串数组 / 对象数组 / {iphone,ipad}）与 screenshotURLs 汇总截图 URL。
function screenshotURLsFrom(app) {
  const urls = [];
  const push = (u) => {
    if (typeof u === "string" && u && !urls.includes(u)) urls.push(u);
  };
  const fromItem = (item) => {
    if (typeof item === "string") push(item);
    else if (item && typeof item === "object") push(item.imageURL ?? item.url);
  };
  if (Array.isArray(app?.screenshotURLs)) app.screenshotURLs.forEach(push);
  const shots = app?.screenshots;
  if (Array.isArray(shots)) shots.forEach(fromItem);
  else if (shots && typeof shots === "object") {
    for (const list of Object.values(shots)) {
      if (Array.isArray(list)) list.forEach(fromItem);
    }
  }
  return urls;
}

// 截图双写：新格式 screenshots + 旧格式 screenshotURLs 同时给出，兼容各客户端。
function normalizedScreenshots(app) {
  const urls = screenshotURLsFrom(app);
  if (!urls.length) return {};
  let screenshots;
  const shots = app?.screenshots;
  if (shots && typeof shots === "object" && !Array.isArray(shots)) {
    screenshots = shots; // {iphone:[...], ipad:[...]} 原样保留
  } else if (
    Array.isArray(shots) &&
    shots.some((s) => s && typeof s === "object" && (s.width || s.height))
  ) {
    screenshots = shots
      .filter((s) => s && typeof s === "object" && (s.imageURL ?? s.url))
      .map((s) => {
        const out = { imageURL: s.imageURL ?? s.url };
        if (s.width) out.width = s.width;
        if (s.height) out.height = s.height;
        return out;
      });
  } else {
    screenshots = urls.map((imageURL) => ({ imageURL }));
  }
  return { screenshots, screenshotURLs: urls };
}

// 从 github.com / raw.githubusercontent.com URL 提取 owner/repo（小写键）。
function repoKeyFromURL(url) {
  const m = String(url ?? "").match(
    /(?:github\.com|raw\.githubusercontent\.com)\/([^/\s]+)\/([^/\s#?]+)/i,
  );
  if (!m) return null;
  let key = `${m[1]}/${m[2].replace(/\.git$/i, "")}`.toLowerCase();
  if (["issuperman/altbridge", "isupxb/altbridge", "iluxb/altbridge"].includes(key))
    key = ALTBRIDGE_REPO; // 旧用户名/旧仓库名别名
  return key;
}

// AltBridge 仓库改名后的旧字符串修正（图标/描述/开发者名）。
function fixRenamed(value, repoFull) {
  if (typeof value !== "string" || repoFull.toLowerCase() !== ALTBRIDGE_REPO) return value;
  return value
    .replaceAll("isSuperman/AltBridge", "iLuxb/Alxa")
    .replaceAll("iLuxb/AltBridge", "iLuxb/Alxa")
    .replaceAll("raw.githubusercontent.com/isSuperman/", "raw.githubusercontent.com/iLuxb/")
    .replaceAll("AltBridge.ipa", "Alxa.ipa")
    .replaceAll("AltBridge", "Alxa");
}

async function fetchJSON(url, { github = false } = {}) {
  const headers = {
    Accept: github ? "application/vnd.github+json" : "application/json",
    "User-Agent": "Alxa-source-builder",
  };
  if (github) {
    headers["X-GitHub-Api-Version"] = "2022-11-28";
    if (GITHUB_TOKEN) headers.Authorization = `Bearer ${GITHUB_TOKEN}`;
  }
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
      if (res.ok) return await res.json();
      const rateLimited =
        (res.status === 403 || res.status === 429) &&
        res.headers.get("x-ratelimit-remaining") === "0";
      const err = new Error(`HTTP ${res.status} ${url}`);
      if (rateLimited) {
        const reset = Number(res.headers.get("x-ratelimit-reset"));
        err.message += reset
          ? `（GitHub 限额已用完，重置于 ${new Date(reset * 1000).toISOString()}）`
          : "（GitHub 限额已用完）";
        throw err;
      }
      if (res.status < 500) throw err; // 4xx 不重试
      lastError = err;
    } catch (err) {
      if (/^HTTP 4/.test(err.message)) throw err;
      lastError = err;
    }
    if (attempt < 3) await sleep(attempt * 1000);
  }
  throw lastError;
}

// ---------- 版本构建 ----------

function parseVersion(tag) {
  const m = String(tag ?? "").match(/(\d+(?:\.\d+){1,3})/);
  if (m) return m[1];
  return String(tag ?? "").trim().replace(/^v/i, "") || "1.0";
}

function parseBuildVersion(tag, oldVersion) {
  const s = String(tag ?? "");
  const m =
    s.match(/build[-_. ]?(\d+)/i) ?? s.match(/\+(\d+)$/) ?? s.match(/-b(\d+)$/i);
  if (m) return m[1];
  if (oldVersion?.buildVersion) return String(oldVersion.buildVersion);
  return "1";
}

function pickIpaAsset(assets, repoName) {
  const ipas = (assets ?? []).filter((a) => /\.ipa$/i.test(a?.name ?? ""));
  if (!ipas.length) return null;
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
  const repoNorm = norm(repoName);
  const score = (a) => {
    const name = a.name.toLowerCase();
    let s = 0;
    if (repoNorm && norm(name).includes(repoNorm)) s += 10;
    if (/standard/.test(name)) s += 2;
    if (/unsigned/.test(name)) s += 1;
    if (/(^|[-_.])ios([-_.]|$)/.test(name)) s += 1;
    if (/tunnel|debug|simulator|macos|tvos|watchos/.test(name)) s -= 8;
    return s;
  };
  return [...ipas].sort(
    (a, b) => score(b) - score(a) || (b.size ?? 0) - (a.size ?? 0),
  )[0];
}

function buildVersions(releases, repoName, oldApp) {
  const oldByVersion = new Map();
  const oldByDownload = new Map();
  for (const v of oldApp?.versions ?? []) {
    if (v?.version && !oldByVersion.has(String(v.version))) {
      oldByVersion.set(String(v.version), v);
    }
    if (v?.downloadURL) oldByDownload.set(v.downloadURL, v);
  }
  const latestOld = oldApp?.versions?.[0];

  const versions = [];
  const seen = new Set();
  for (const release of releases ?? []) {
    if (release?.draft || release?.prerelease) continue;
    const asset = pickIpaAsset(release.assets, repoName);
    if (!asset?.browser_download_url) continue;
    const version = parseVersion(release.tag_name);
    const oldSame =
      oldByDownload.get(asset.browser_download_url) ?? oldByVersion.get(version);
    const buildVersion = parseBuildVersion(release.tag_name, oldSame);
    const dedupeKey = `${version}+${buildVersion}+${asset.browser_download_url}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const entry = {
      version,
      buildVersion,
      date: release.published_at ?? release.created_at ?? oldSame?.date,
      downloadURL: asset.browser_download_url,
      size: asset.size ?? oldSame?.size ?? 0,
    };
    const sha256 =
      typeof asset.digest === "string" && asset.digest.startsWith("sha256:")
        ? asset.digest.slice("sha256:".length)
        : oldSame?.sha256;
    if (sha256) entry.sha256 = sha256;
    const minOSVersion = oldSame?.minOSVersion ?? latestOld?.minOSVersion;
    if (minOSVersion) entry.minOSVersion = minOSVersion;
    if (oldSame?.marketingVersion) entry.marketingVersion = oldSame.marketingVersion;
    entry.localizedDescription =
      truncate(release.body, VERSION_DESC_MAX) ||
      oldSame?.localizedDescription ||
      release.name ||
      version;
    entry.beta = false;
    versions.push(entry);
  }
  return versions;
}

// 旧格式顶层字段镜像最新版本，兼容只认旧字段的客户端。
function legacyFields(versions) {
  const latest = versions[0];
  if (!latest) return {};
  return {
    version: latest.version,
    versionDate: latest.date,
    versionDescription: latest.localizedDescription,
    downloadURL: latest.downloadURL,
    size: latest.size,
  };
}

// ---------- 图标解析 ----------
// 与客户端 ABLocalSource 同一套评分（docker 版 icon.mjs pickTreeIcon 演进，
// 踩坑见 altbridge-docker/docs/development-notes.md 图标策略）：
// 硬排除 .icon/Assets 图层、imageset、badge/screenshot、Pods/依赖/
// appex·app·framework·bundle、Widget/Extension/Action 扩展、mac 目录、
// Design/icons；.icon 存在时成品预览 PNG 优先（helix appiconset 只有
// 灰色版）；精确 AppIcon.appiconset > 其它 appiconset > 散装；
// grey 强扣分、备选集扣分、dark/tinted 扣分、light 加分。
// appiconset 内以 Contents.json 声明为准（appearances/idiom/size）。
// 只有 .icon 分层（HotCards）时合成 PNG 到仓库 icons/ 托管。
// 仓库无图标时从 Release IPA 提取 AppIcon 托管到 icons/（Range 请求只取
// zip 中央目录与图标条目，不整包下载）；提取失败用源图标占位，不再用作者头像。

const BAD_ICON_DIRS = new Set([
  "pods", "dependencies", "base64", "altserver", "altbackup", "altdaemon",
  "altjit", "alttests", "fileicons", "preview content",
]);

function iconPixelSize(name) {
  const scaleMatch = name.match(/@([23])x/);
  if (scaleMatch) {
    const prefix = name.slice(0, scaleMatch.index);
    const baseMatch = prefix.match(/(\d+(?:\.\d+)?)$/);
    const base = baseMatch ? parseFloat(baseMatch[1]) : 0;
    return Math.round((base >= 20 ? base : 60) * Number(scaleMatch[1]));
  }
  const known = [1024, 512, 256, 180, 167, 152, 120, 87, 80, 76, 60, 58, 40, 29, 20];
  let best = 0;
  for (const m of name.matchAll(/\d+/g)) {
    const n = Number(m[0]);
    if (known.includes(n)) best = Math.max(best, n);
  }
  return best;
}

function iconScore(path, fileSize, hasIconComposer, repoName) {
  const lower = path.toLowerCase();
  const name = lower.split("/").pop();
  const parts = lower.split("/");
  if (lower.includes(".icon/")) return -9999;
  if (lower.includes(".imageset/")) return -9999;
  if (name.includes("badge") || name.includes("screenshot")) return -9999;
  for (const part of parts) {
    if (BAD_ICON_DIRS.has(part)) return -9999;
    if (/\.(appex|app|framework|bundle)$/.test(part)) return -9999;
    if (/(widget|extension|saveaction|actionextension)$/.test(part)) return -9999;
  }
  if (lower.includes("design/icons/")) return -9999;

  const setName = parts.find((p) => p.endsWith(".appiconset")) ?? null;
  const inAppIconSet = Boolean(setName);
  const isPreview = parts.length <= 3 &&
    (name === "icon.png" || name === "icon.jpg" ||
     name.startsWith("previewicon") || name.startsWith("app-icon") ||
     name.startsWith("app_icon"));
  if (!inAppIconSet && !isPreview && !name.includes("icon")) return -9999;

  let score = 0;
  if (hasIconComposer && isPreview) score += 600;
  else if (setName === "appicon.appiconset") score += 400;
  else if (inAppIconSet) score += 250;
  else if (isPreview) score += 180;
  else score += 120;
  if (name.includes("appicon") || name.includes("icon-1024") ||
      name.includes("icon1024")) score += 40;
  if (setName && setName !== "appicon.appiconset") {
    if (setName.includes("grey") || setName.includes("gray")) score -= 500;
    else if (setName.startsWith("appicon-") || setName.startsWith("appiconflat") ||
             setName.includes("alternate") || setName.includes("darkonly") ||
             setName.includes("lightonly")) score -= 250;
  }
  if (lower.includes("grey") || lower.includes("gray")) score -= 500;
  for (const part of parts) {
    if (part.endsWith("mac") || part.includes("macos")) score -= 250;
  }
  if (/dark|tinted|night/.test(name)) score -= 200;
  if (/light|primary/.test(name)) score += 60;
  if (/ \d+\.(png|jpe?g)$/.test(name)) score -= 300;
  if (repoName && parts.includes(repoName.toLowerCase())) score += 80;
  score -= (parts.length - 1) * 6;
  const size = iconPixelSize(name);
  score += size >= 1024 ? 60 : size >= 512 ? 50 : size >= 256 ? 42
    : size >= 180 ? 36 : size >= 120 ? 28 : size > 0 ? 14
    : inAppIconSet ? 30 : 15;
  const kb = (fileSize ?? 0) / 1024;
  if (kb > 0 && kb < 4) score -= 40;
  else if (kb >= 20 && kb <= 400) score += 10;
  return score;
}

function rawURL(repoFull, branch, filePath) {
  const safe = filePath.split("/").map(encodeURIComponent).join("/");
  return `https://raw.githubusercontent.com/${repoFull}/${encodeURIComponent(branch)}/${safe}`;
}

// Contents.json 声明优先：idiom universal/iphone/ios-marketing、
// 无 appearance 或 light、size×scale 最大（1024 优先）。
function declaredIconFilename(contents) {
  let best = null;
  let bestScore = -1;
  for (const item of contents?.images ?? []) {
    const filename = item?.filename;
    if (!filename) continue;
    const idiom = String(item.idiom ?? "").toLowerCase();
    if (idiom && !["universal", "iphone", "ios-marketing"].includes(idiom)) continue;
    let score = 0;
    for (const ap of item.appearances ?? []) {
      const value = String(ap?.value ?? "").toLowerCase();
      if (value === "dark" || value === "tinted") score -= 1000;
      else if (value === "light") score += 50;
    }
    const points = parseFloat(item.size) || 0;
    const scale = parseFloat(item.scale) || 1;
    score += points * scale;
    if (idiom === "ios-marketing") score += 2000;
    if (score > bestScore) { bestScore = score; best = filename; }
  }
  return bestScore > -500 ? best : null;
}

// ---- .icon 合成（移植 docker iconcomposer.mjs）----
function parseIconColor(str) {
  const s = String(str ?? "").trim();
  const i = s.indexOf(":");
  if (i < 0) return s || "#000";
  const space = s.slice(0, i);
  const nums = s.slice(i + 1).split(",").map((x) => parseFloat(x));
  let r, g, b, a = 1;
  if (space === "extended-gray" && nums.length >= 1) {
    r = g = b = nums[0];
    if (nums.length > 1) a = nums[1];
  } else if (nums.length >= 3) {
    [r, g, b] = nums;
    if (nums.length > 3) a = nums[3];
  } else return "#000";
  const byte = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
  return `rgba(${byte(r)},${byte(g)},${byte(b)},${a})`;
}

function buildComposedSvg(iconJson, dataURIByName) {
  const size = 1024;
  const fill = iconJson.fill ?? {};
  let bg = "";
  const gradient = fill["linear-gradient"];
  if (Array.isArray(gradient) && gradient.length >= 2) {
    const o = fill.orientation ?? {};
    const sx = o.start?.x ?? 0.5, sy = o.start?.y ?? 0;
    const ex = o.stop?.x ?? 0.5, ey = o.stop?.y ?? 1;
    const stops = gradient.map((c, i) =>
      `<stop offset="${gradient.length > 1 ? i / (gradient.length - 1) : 0}" stop-color="${parseIconColor(c)}"/>`).join("");
    bg = `<defs><linearGradient id="bg" x1="${sx}" y1="${sy}" x2="${ex}" y2="${ey}">${stops}</linearGradient></defs>` +
      `<rect width="${size}" height="${size}" fill="url(#bg)"/>`;
  } else if (fill.solid) {
    bg = `<rect width="${size}" height="${size}" fill="${parseIconColor(fill.solid)}"/>`;
  }
  const layers = [];
  // Icon Composer groups 第一组在最上层，绘制时逆序（后画在上）
  for (const group of [...(iconJson.groups ?? [])].reverse()) {
    for (const layer of [...(group.layers ?? [])].reverse()) {
      const uri = dataURIByName[layer["image-name"]];
      if (!uri) continue;
      const pos = layer.position ?? {};
      const scale = typeof pos.scale === "number" ? pos.scale : 1;
      const tr = pos["translation-in-points"] ?? [0, 0];
      const opacity = typeof layer.opacity === "number" ? layer.opacity : 1;
      layers.push(`<g opacity="${opacity}" transform="translate(${size / 2 + (tr[0] ?? 0)} ${size / 2 + (tr[1] ?? 0)}) scale(${scale}) translate(${-size / 2} ${-size / 2})"><image x="0" y="0" width="${size}" height="${size}" href="${uri}"/></g>`);
    }
  }
  if (!layers.length) return null;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${bg}${layers.join("")}</svg>`;
}

async function renderSvgToPng(svg) {
  const { spawn } = await import("node:child_process");
  return await new Promise((resolve) => {
    const p = spawn("rsvg-convert", ["-w", "1024", "-f", "png"]);
    const chunks = [];
    p.stdout.on("data", (d) => chunks.push(d));
    p.on("error", () => resolve(null)); // 没装 librsvg 时回退旧图标
    p.on("close", (code) =>
      resolve(code === 0 && chunks.length ? Buffer.concat(chunks) : null));
    p.stdin.end(svg);
  });
}

async function fetchRawBuffer(url) {
  const headers = { "User-Agent": "Alxa-source-builder" };
  if (GITHUB_TOKEN) headers.Authorization = `Bearer ${GITHUB_TOKEN}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// 只有 .icon 分层时合成 PNG 写到仓库 icons/<owner>-<repo>.png 并托管引用。
async function composeIconToRepo(repoFull, branch, iconDir) {
  const iconJson = JSON.parse(
    (await fetchRawBuffer(rawURL(repoFull, branch, `${iconDir}/icon.json`))).toString("utf8"));
  const names = new Set();
  for (const group of iconJson.groups ?? [])
    for (const layer of group.layers ?? [])
      if (layer["image-name"]) names.add(layer["image-name"]);
  const dataURIByName = {};
  for (const name of names) {
    try {
      const buf = await fetchRawBuffer(
        rawURL(repoFull, branch, `${iconDir}/Assets/${name}`));
      const mime = name.toLowerCase().endsWith(".svg") ? "image/svg+xml" : "image/png";
      dataURIByName[name] = `data:${mime};base64,${buf.toString("base64")}`;
    } catch { /* 单个图层缺失不影响整体 */ }
  }
  const svg = buildComposedSvg(iconJson, dataURIByName);
  if (!svg) return null;
  const png = await renderSvgToPng(svg);
  if (!png) return null;
  const fileName = `${repoFull.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.png`;
  const iconsDir = path.join(rootDir, "icons");
  await mkdir(iconsDir, { recursive: true });
  const filePath = path.join(iconsDir, fileName);
  // 内容没变不重写，避免无谓 commit
  const existing = existsSync(filePath) ? await readFile(filePath) : null;
  if (!existing || !existing.equals(png)) await writeFile(filePath, png);
  return `https://raw.githubusercontent.com/iLuxb/Alxa/main/icons/${fileName}`;
}

// 每仓图标解析：拉 tree 评分选图；失败返回 null（调用方保留旧 iconURL）。
async function resolveRepoIcon(repoFull, branch, repoName) {
  const treeData = await fetchJSON(
    `https://api.github.com/repos/${repoFull}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { github: true });
  const tree = Array.isArray(treeData?.tree) ? treeData.tree : [];
  if (!tree.length) return null;
  const iconJsonEntry = tree.find((t) => /\.icon\/icon\.json$/i.test(t.path ?? ""));
  const hasIconComposer = Boolean(iconJsonEntry);
  const treePaths = new Set(tree.map((t) => t.path));
  let best = null;
  let bestScore = -9999;
  for (const t of tree) {
    if (t.type !== "blob" || !/\.(png|jpe?g)$/i.test(t.path ?? "")) continue;
    const score = iconScore(t.path, t.size, hasIconComposer, repoName);
    if (score > bestScore) { bestScore = score; best = t.path; }
  }
  if (best && bestScore > 0) {
    const setMatch = best.match(/^(.*\.appiconset)\//i);
    if (setMatch) {
      try {
        const contents = JSON.parse((await fetchRawBuffer(
          rawURL(repoFull, branch, `${setMatch[1]}/Contents.json`))).toString("utf8"));
        const declared = declaredIconFilename(contents);
        const declaredPath = declared ? `${setMatch[1]}/${declared}` : null;
        if (declaredPath && treePaths.has(declaredPath)) best = declaredPath;
      } catch { /* Contents 读不到就用评分结果 */ }
    }
    return rawURL(repoFull, branch, best);
  }
  if (iconJsonEntry) {
    const iconDir = iconJsonEntry.path.replace(/\/icon\.json$/i, "");
    return await composeIconToRepo(repoFull, branch, iconDir);
  }
  return null;
}


// ---------- IPA 图标/应用名提取（Range 读 zip，不整包下载）----------

async function fetchRange(url, start, end) {
  const res = await fetch(url, {
    headers: { "User-Agent": "Alxa-source-builder", Range: `bytes=${start}-${end}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (res.status !== 206) throw new Error(`Range 请求失败 HTTP ${res.status}`);
  return { buf: Buffer.from(await res.arrayBuffer()), contentRange: res.headers.get("content-range") };
}

// 解析 zip 中央目录，返回条目列表（name/method/compressedSize/localOffset）。
async function zipEntries(url) {
  const { contentRange } = await fetchRange(url, 0, 0);
  const total = Number(contentRange?.split("/")[1]);
  if (!total) throw new Error("无法确定 IPA 大小");
  const tailLen = Math.min(total, 70_000);
  const { buf: tail } = await fetchRange(url, total - tailLen, total - 1);
  const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error("IPA 不是有效 zip（无 EOCD）");
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    // ZIP64：EOCD 前 20 字节是 locator，指向 zip64 EOCD
    const loc = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]));
    if (loc < 0) throw new Error("ZIP64 locator 缺失");
    const z64Offset = Number(tail.readBigUInt64LE(loc + 8));
    const { buf: z64 } = await fetchRange(url, z64Offset, z64Offset + 55);
    cdSize = Number(z64.readBigUInt64LE(40));
    cdOffset = Number(z64.readBigUInt64LE(48));
  }
  const { buf: cd } = await fetchRange(url, cdOffset, cdOffset + cdSize - 1);
  const entries = [];
  let pos = 0;
  while (pos + 46 <= cd.length && cd.readUInt32LE(pos) === 0x02014b50) {
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    entries.push({
      name: cd.toString("utf8", pos + 46, pos + 46 + nameLen),
      method: cd.readUInt16LE(pos + 10),
      compressedSize: cd.readUInt32LE(pos + 20),
      localOffset: cd.readUInt32LE(pos + 42),
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function zipEntryData(url, entry) {
  const { buf: head } = await fetchRange(url, entry.localOffset, entry.localOffset + 29);
  if (head.readUInt32LE(0) !== 0x04034b50) throw new Error("zip 本地头损坏");
  const dataStart = entry.localOffset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  const { buf } = await fetchRange(url, dataStart, dataStart + entry.compressedSize - 1);
  if (entry.method === 0) return buf;
  if (entry.method === 8) return inflateRawSync(buf);
  throw new Error(`不支持的 zip 压缩方式 ${entry.method}`);
}

// .app 根目录 AppIcon 评分：iphone 尺寸优先，其次像素大；排除备用/深色/着色。
function ipaIconScore(name) {
  const base = name.split("/").pop().toLowerCase();
  if (!/^(appicon|icon)/.test(base)) return -9999;
  if (/alternate|dark|tinted|launch|splash|spotlight|settings|notification/.test(base)) return -9999;
  let score = iconPixelSize(base);
  if (base.includes("60x60")) score += 200;
  if (base.includes("@3x")) score += 30;
  if (base.includes("ipad")) score -= 40;
  if (base.startsWith("appicon")) score += 50;
  return score;
}

// ---- Info.plist 解析（无依赖：二进制 bplist00 + XML 两种格式）----

// 二进制 plist 通用解析：trailer 定位 offset 表，递归解析对象图（带 memo
// 防共享引用重复展开，深度/数量设限防畸形文件）。
function parseBinaryPlist(buf) {
  if (buf.length < 40 || buf.toString("ascii", 0, 8) !== "bplist00") {
    throw new Error("不是二进制 plist");
  }
  const trailer = buf.length - 32;
  const offsetIntSize = buf[trailer + 6];
  const objectRefSize = buf[trailer + 7];
  const numObjects = Number(buf.readBigUInt64BE(trailer + 8));
  const topObject = Number(buf.readBigUInt64BE(trailer + 16));
  const offsetTableOffset = Number(buf.readBigUInt64BE(trailer + 24));
  if (!offsetIntSize || !objectRefSize || numObjects > 1_000_000 ||
      offsetTableOffset + numObjects * offsetIntSize > trailer) {
    throw new Error("二进制 plist trailer 不合法");
  }
  const readBE = (start, size) => {
    let v = 0;
    for (let i = 0; i < size; i++) v = v * 256 + buf[start + i];
    return v;
  };
  const offsets = [];
  for (let i = 0; i < numObjects; i++) {
    offsets.push(readBE(offsetTableOffset + i * offsetIntSize, offsetIntSize));
  }
  const memo = new Map();
  const parseObject = (index, depth) => {
    if (depth > 64) throw new Error("二进制 plist 嵌套过深");
    if (memo.has(index)) return memo.get(index);
    const offset = offsets[index];
    if (offset === undefined || offset >= offsetTableOffset) {
      throw new Error("二进制 plist 对象偏移不合法");
    }
    const marker = buf[offset];
    const type = marker >> 4;
    const info = marker & 0x0f;
    let length = info;
    let pos = offset + 1;
    if (info === 0x0f && type !== 0x0) {
      // 长度另存为紧随其后的 int 对象
      const intMarker = buf[pos];
      if ((intMarker >> 4) !== 0x1) throw new Error("二进制 plist 长度对象不合法");
      const intSize = 1 << (intMarker & 0x0f);
      length = readBE(pos + 1, intSize);
      pos += 1 + intSize;
    }
    let value;
    switch (type) {
      case 0x0: // null / false / true / fill
        value = info === 0x9 ? true : info === 0x8 ? false : null;
        break;
      case 0x1: // int（1/2/4/8/16 字节）
        value = readBE(pos, 1 << info);
        break;
      case 0x2: // real
        value = (1 << info) === 4 ? buf.readFloatBE(pos) : buf.readDoubleBE(pos);
        break;
      case 0x3: // date
        value = buf.readDoubleBE(pos);
        break;
      case 0x4: // data
        value = buf.subarray(pos, pos + length);
        break;
      case 0x5: // ASCII string
        value = buf.toString("utf8", pos, pos + length);
        break;
      case 0x6: { // UTF-16BE string（length 为字符数）
        const bytes = Buffer.from(buf.subarray(pos, pos + length * 2));
        bytes.swap16();
        value = bytes.toString("utf16le");
        break;
      }
      case 0x8: // uid
        value = readBE(pos, info + 1);
        break;
      case 0xa: { // array
        value = [];
        memo.set(index, value);
        for (let i = 0; i < length; i++) {
          value.push(parseObject(readBE(pos + i * objectRefSize, objectRefSize), depth + 1));
        }
        break;
      }
      case 0xd: { // dict：先 length 个 key 引用，再 length 个 value 引用
        value = {};
        memo.set(index, value);
        for (let i = 0; i < length; i++) {
          const key = parseObject(readBE(pos + i * objectRefSize, objectRefSize), depth + 1);
          const val = parseObject(
            readBE(pos + (length + i) * objectRefSize, objectRefSize), depth + 1);
          if (typeof key === "string") value[key] = val;
        }
        break;
      }
      default:
        throw new Error(`二进制 plist 不支持的对象类型 0x${type.toString(16)}`);
    }
    memo.set(index, value);
    return value;
  };
  return parseObject(topObject, 0);
}

function decodeXmlEntities(text) {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

// 真实应用名清洗：空名、构建变量（$(PRODUCT_NAME) 等未展开）、控制字符、
// 过长一律视为无可用名，调用方回退旧名/仓库名。
function cleanAppName(value) {
  if (typeof value !== "string") return null;
  const s = value.trim().replace(/\s+/g, " ");
  if (!s || [...s].length > 80 || /\$\(|\$\{/.test(s) || /[\u0000-\u001f\u007f]/.test(s)) {
    return null;
  }
  return s;
}

// 从 Info.plist 字节取应用名：CFBundleDisplayName 优先，其次 CFBundleName。
// 解析不出返回 null（不抛错，属确定性无名，可缓存）。
export function appNameFromInfoPlist(buf) {
  try {
    if (buf.toString("ascii", 0, 8) === "bplist00") {
      const root = parseBinaryPlist(buf);
      if (!root || typeof root !== "object") return null;
      return cleanAppName(root.CFBundleDisplayName) ?? cleanAppName(root.CFBundleName);
    }
    const text = buf.toString("utf8");
    if (!text.includes("<plist")) return null;
    const xmlValue = (key) => {
      const m = text.match(
        new RegExp(`<key>${key}</key>\\s*<string>([\\s\\S]*?)</string>`));
      return m ? cleanAppName(decodeXmlEntities(m[1])) : null;
    };
    return xmlValue("CFBundleDisplayName") ?? xmlValue("CFBundleName");
  } catch {
    return null;
  }
}

// 应用名缓存：icons/app-names.json（随 workflow 的 `git add source.json
// icons/` 一并提交，跨轮次复用）。键 "<owner>/<repo>@<version>"，值
// { name: string|null, noIcon?: true }；name 为 null 表示该版本 IPA 已确认
// 无可用名（不再重试），noIcon 表示已确认 IPA 内无可用图标。网络/zip 失败
// 不写缓存，下一轮重试。旧版本条目在每轮重建时自然淘汰。
const NAME_CACHE_FILE = "app-names.json";

async function loadNameCache() {
  const file = path.join(rootDir, "icons", NAME_CACHE_FILE);
  if (!existsSync(file)) return {};
  try {
    const data = JSON.parse(await readFile(file, "utf8"));
    return data && typeof data === "object" && data.names && typeof data.names === "object"
      ? data.names
      : {};
  } catch {
    console.warn("警告：应用名缓存读取失败，本轮重新提取");
    return {};
  }
}

async function saveNameCache(names) {
  const iconsDir = path.join(rootDir, "icons");
  const file = path.join(iconsDir, NAME_CACHE_FILE);
  const sorted = Object.fromEntries(
    Object.entries(names).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const text = JSON.stringify({ version: 1, names: sorted }, null, 2) + "\n";
  if (existsSync(file) && (await readFile(file, "utf8")) === text) return;
  await mkdir(iconsDir, { recursive: true });
  await writeFile(file, text);
}

// 一次 Range 读 zip 中央目录，按需同时取 AppIcon 与 Info.plist 应用名，
// 避免为图标和名称各下载一遍目录。图标写 icons/<owner>-<repo>-<version>.*
// 托管（同版本文件已存在直接复用）；名称由调用方写缓存。
// 返回 { iconURL, appName, nameChecked, iconChecked }：*Checked 为 true 表示
// 已确定性查过（结果可能为 null，可缓存）；网络失败时抛错，调用方不缓存。
export async function extractIpaInfo(repoFull, version, downloadURL, { needIcon, needName }) {
  const slug = repoFull.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const safeVersion = String(version).replace(/[^a-z0-9.]+/gi, "-");
  const iconsDir = path.join(rootDir, "icons");
  let iconURL = null;
  if (needIcon) {
    for (const ext of ["png", "jpg"]) {
      if (existsSync(path.join(iconsDir, `${slug}-${safeVersion}.${ext}`))) {
        iconURL = `https://raw.githubusercontent.com/iLuxb/Alxa/main/icons/${slug}-${safeVersion}.${ext}`;
        break;
      }
    }
  }
  const result = { iconURL, appName: null, nameChecked: false, iconChecked: Boolean(iconURL) };
  if ((!needIcon || iconURL) && !needName) return result;

  const entries = await zipEntries(downloadURL);

  if (needName) {
    // 主 App 的 Info.plist：Payload/<App>.app/Info.plist（排除 PlugIns/Watch 等嵌套包）
    const plistEntry = entries
      .filter((e) => /^Payload\/[^/]+\.app\/Info\.plist$/i.test(e.name))
      .sort((a, b) => a.name.length - b.name.length)[0];
    if (!plistEntry || plistEntry.compressedSize >= 5 * 1024 * 1024) {
      result.nameChecked = true; // 无 Info.plist，确定性无名
    } else {
      const data = await zipEntryData(downloadURL, plistEntry);
      result.appName = appNameFromInfoPlist(data);
      result.nameChecked = true;
    }
  }

  if (needIcon && !iconURL) {
    const candidates = entries
      .filter((e) => /^Payload\/[^/]+\.app\/[^/]+\.(png|jpe?g)$/i.test(e.name))
      .map((e) => ({ ...e, score: ipaIconScore(e.name) }))
      .filter((e) => e.score > 0 && e.compressedSize < 5 * 1024 * 1024)
      .sort((a, b) => b.score - a.score);
    result.iconChecked = true;
    if (candidates.length) {
      const data = await zipEntryData(downloadURL, candidates[0]);
      const isPng = data.length > 24 && data.readUInt32BE(0) === 0x89504e47;
      const isJpg = data.length > 3 && data[0] === 0xff && data[1] === 0xd8;
      if ((isPng || isJpg) && !(isPng && data.readUInt32BE(16) < 60)) {
        const ext = isPng ? "png" : "jpg";
        await mkdir(iconsDir, { recursive: true });
        const fileName = `${slug}-${safeVersion}.${ext}`;
        await writeFile(path.join(iconsDir, fileName), data);
        for (const f of await readdir(iconsDir)) {
          if (new RegExp(`^${slug}-[0-9]`).test(f) && f !== fileName) {
            await unlink(path.join(iconsDir, f)).catch(() => {});
          }
        }
        result.iconURL = `https://raw.githubusercontent.com/iLuxb/Alxa/main/icons/${fileName}`;
      }
    }
  }
  return result;
}

// 兼容旧调用：只提取图标。
export async function extractIpaIcon(repoFull, version, downloadURL) {
  const { iconURL } = await extractIpaInfo(repoFull, version, downloadURL,
    { needIcon: true, needName: false });
  return iconURL;
}

// ---------- 应用条目 ----------

async function buildRepoApp(repoFull, oldApp, config, nameCache, nextNameCache) {
  const [owner, repoName] = repoFull.split("/");
  const api = `https://api.github.com/repos/${owner}/${repoName}`;
  const repo = await fetchJSON(api, { github: true });
  const releases = await fetchJSON(`${api}/releases?per_page=30`, { github: true });
  let versions = buildVersions(releases, repoName, oldApp);
  if (repoFull.toLowerCase() === ALTBRIDGE_REPO) {
    versions = pinAltBridgeVersions(versions);
  }
  if (!versions.length) throw new Error("没有带 .ipa 的正式版 Release");

  // 图标每轮重新解析（旧 iconURL 可能是头像/灰版/图层误选），失败才保留旧值。
  // 仓库无图标时从最新 Release IPA 提取 AppIcon 托管（同版本缓存复用）。
  let resolvedIcon = null;
  try {
    resolvedIcon = await resolveRepoIcon(
      repoFull, repo.default_branch || "main", repoName);
  } catch (err) {
    console.warn(`警告：${repoFull} 图标解析失败（${err.message}）`);
  }
  // 应用名以 IPA Info.plist 真实名为准（仓库名常与真实名不一致，如
  // FilzaJailed27/HG-ios）；同版本查过一次即缓存，不重复下载。
  // 与图标提取共用一次 Range 读 zip。提取失败回退旧名/仓库名且不写缓存。
  const latest = versions[0];
  const cacheKey = `${repoFull.toLowerCase()}@${latest.version}`;
  const cached = nameCache[cacheKey];
  let ipaName = cached?.name ?? null;
  const needName = cached === undefined;
  const needIcon = !resolvedIcon && !cached?.noIcon;
  if ((needName || needIcon) && latest.downloadURL) {
    try {
      const info = await extractIpaInfo(repoFull, latest.version, latest.downloadURL,
        { needIcon, needName });
      if (info.iconURL) {
        resolvedIcon = info.iconURL;
        console.log(`图标 ${repoFull}：IPA 提取托管`);
      }
      if (needName && info.nameChecked) ipaName = info.appName;
      const entry = { ...(cached ?? {}), name: ipaName };
      if (needIcon && info.iconChecked && !info.iconURL) entry.noIcon = true;
      if (info.iconURL) delete entry.noIcon;
      nextNameCache[cacheKey] = entry;
      if (ipaName) console.log(`应用名 ${repoFull}：IPA 真实名「${ipaName}」`);
    } catch (err) {
      console.warn(`警告：${repoFull} IPA 图标/应用名提取失败（${err.message}）`);
      if (cached !== undefined) nextNameCache[cacheKey] = cached;
    }
  } else if (cached !== undefined) {
    nextNameCache[cacheKey] = cached;
  }
  // 旧图标若是作者头像不再保留，落到源图标占位
  const oldIcon = fixRenamed(oldApp?.iconURL, repoFull);
  const usableOldIcon =
    oldIcon && !/^https:\/\/github\.com\/[^/]+\.png(\?|$)/.test(oldIcon) ? oldIcon : null;
  const description = String(repo.description ?? "").trim();
  const name =
    fixRenamed(ipaName, repoFull) ||
    fixRenamed(oldApp?.name, repoFull) ||
    repo.name ||
    repoName;
  const developerName =
    repoFull.toLowerCase() === ALTBRIDGE_REPO && oldApp?.developerName === "isSuperman"
      ? "iLuxb"
      : oldApp?.developerName || repo.owner?.login || owner;
  const subtitle =
    fixRenamed(oldApp?.subtitle, repoFull) ||
    truncate(description, 80) ||
    `${name} · by ${developerName}`;
  const localizedDescription =
    fixRenamed(oldApp?.localizedDescription, repoFull) ||
    (description
      ? `${description}\n\n来源：https://github.com/${repoFull}`
      : `来源：https://github.com/${repoFull}`);

  return {
    name,
    bundleIdentifier:
      oldApp?.bundleIdentifier ||
      `local.${owner}-${repoName}`.toLowerCase().replace(/[^a-z0-9.-]/g, "-"),
    developerName,
    subtitle,
    localizedDescription,
    iconURL: resolvedIcon || usableOldIcon || config.iconURL,
    tintColor: normalizeTint(oldApp?.tintColor, normalizeTint(config.tintColor)),
    category: normalizeCategory(oldApp?.category, "developer"),
    ...normalizedScreenshots(oldApp),
    versions,
    appPermissions: normalizePermissions(oldApp?.appPermissions),
    sourceURL: `https://github.com/${repoFull}`,
    ...legacyFields(versions),
  };
}

// 失败时保留旧条目，仅做字段规范化与仓库改名修正。
function retainedRepoApp(oldApp, repoFull) {
  const app = structuredClone(oldApp);
  app.category = normalizeCategory(app.category, "developer");
  app.tintColor = normalizeTint(app.tintColor);
  Object.assign(app, normalizedScreenshots(app));
  app.appPermissions = normalizePermissions(app.appPermissions);
  app.sourceURL = `https://github.com/${repoFull}`;
  app.iconURL = fixRenamed(app.iconURL, repoFull);
  app.localizedDescription = fixRenamed(app.localizedDescription, repoFull);
  if (repoFull.toLowerCase() === ALTBRIDGE_REPO) {
    if (app.developerName === "isSuperman") app.developerName = "iLuxb";
    // 保留旧条目时同样换永久链接，避免指向已被删除的旧 Release。
    app.versions = pinAltBridgeVersions(app.versions);
    Object.assign(app, legacyFields(app.versions));
  }
  return app;
}

function normalizeCuratedApp(feedApp, sourceURL) {
  const app = structuredClone(feedApp);
  app.category = normalizeCategory(app.category, "other");
  app.tintColor = normalizeTint(app.tintColor);
  Object.assign(app, normalizedScreenshots(app));
  app.appPermissions = normalizePermissions(app.appPermissions);
  if (!Array.isArray(app.versions) || !app.versions.length) {
    if (app.version && app.downloadURL) {
      app.versions = [
        {
          version: String(app.version),
          buildVersion: String(app.buildVersion ?? "1"),
          date: app.versionDate,
          downloadURL: app.downloadURL,
          size: app.size ?? 0,
          ...(app.sha256 ? { sha256: app.sha256 } : {}),
          ...(app.minOSVersion ? { minOSVersion: app.minOSVersion } : {}),
          localizedDescription: app.versionDescription ?? app.localizedDescription ?? "",
          beta: false,
        },
      ];
    } else {
      app.versions = [];
    }
  }
  // 旧格式字段缺失时用最新版本补齐。
  for (const [k, v] of Object.entries(legacyFields(app.versions))) {
    if (app[k] === undefined) app[k] = v;
  }
  app.sourceURL = sourceURL;
  return app;
}

async function buildCuratedApp(item, oldApp) {
  const feed = await fetchJSON(item.sourceURL);
  const found = (feed?.apps ?? []).find(
    (a) => a?.bundleIdentifier === item.bundleIdentifier,
  );
  if (!found) throw new Error(`feed 中找不到 ${item.bundleIdentifier}`);
  return normalizeCuratedApp(found, item.sourceURL);
}

// ---------- 主流程 ----------

async function readJSON(file, { required = true } = {}) {
  if (!existsSync(file)) {
    if (required) throw new Error(`文件不存在：${file}`);
    return null;
  }
  return JSON.parse(await readFile(file, "utf8"));
}

async function main() {
  const config = await readJSON(configPath);
  const existingText = existsSync(sourcePath) ? await readFile(sourcePath, "utf8") : "";
  const existing = existingText ? JSON.parse(existingText) : { apps: [] };
  const oldApps = Array.isArray(existing.apps) ? existing.apps : [];

  const oldByRepo = new Map();
  const oldByBundle = new Map();
  for (const app of oldApps) {
    if (app?.bundleIdentifier && !oldByBundle.has(app.bundleIdentifier)) {
      oldByBundle.set(app.bundleIdentifier, app);
    }
    const keys = new Set([
      repoKeyFromURL(app?.sourceURL),
      repoKeyFromURL(app?.versions?.[0]?.downloadURL),
      repoKeyFromURL(app?.downloadURL),
    ]);
    for (const key of keys) {
      if (key && !oldByRepo.has(key)) oldByRepo.set(key, app);
    }
  }

  const repos = [];
  const seenRepos = new Set();
  for (const raw of config.repos ?? []) {
    let repoFull = String(raw).trim().replace(/^https:\/\/github\.com\//i, "");
    // 旧用户名归一：手机发布可能把 issuperman/altbridge 写回清单，
    // 入口统一成 iLuxb/AltBridge，永久链接等修正才不会被绕过
    if (["issuperman/altbridge", "isupxb/altbridge", "iluxb/altbridge", ALTBRIDGE_REPO].includes(repoFull.toLowerCase()))
      repoFull = "iLuxb/Alxa";
    if (!/^[^/\s]+\/[^/\s]+$/.test(repoFull)) {
      console.warn(`警告：跳过不合法的仓库条目 ${JSON.stringify(raw)}`);
      continue;
    }
    const key = repoFull.toLowerCase();
    if (seenRepos.has(key)) continue;
    seenRepos.add(key);
    repos.push(repoFull);
  }
  const curated = (config.curated ?? []).filter(
    (c) => c?.sourceURL && c?.bundleIdentifier,
  );

  const nameCache = await loadNameCache();
  const nextNameCache = {};
  const apps = [];
  let retained = 0;
  for (const repoFull of repos) {
    const oldApp = oldByRepo.get(repoFull.toLowerCase());
    try {
      apps.push(await buildRepoApp(repoFull, oldApp, config, nameCache, nextNameCache));
      console.log(`ok ${repoFull}`);
    } catch (err) {
      if (oldApp) {
        retained++;
        console.warn(`警告：${repoFull} 拉取失败（${err.message}），保留旧条目`);
        // 保留旧条目时其版本的应用名缓存一并保留，避免恢复后重复提取
        const oldVersion = oldApp.versions?.[0]?.version;
        const oldKey = oldVersion ? `${repoFull.toLowerCase()}@${oldVersion}` : null;
        if (oldKey && nameCache[oldKey] !== undefined) {
          nextNameCache[oldKey] = nameCache[oldKey];
        }
        apps.push(retainedRepoApp(oldApp, repoFull));
      } else {
        console.warn(`警告：${repoFull} 拉取失败（${err.message}），且无旧条目可保留`);
      }
    }
  }
  for (const item of curated) {
    const oldApp = oldByBundle.get(item.bundleIdentifier);
    try {
      apps.push(await buildCuratedApp(item, oldApp));
      console.log(`ok curated ${item.bundleIdentifier}`);
    } catch (err) {
      if (oldApp) {
        retained++;
        console.warn(
          `警告：精选 ${item.bundleIdentifier} 拉取失败（${err.message}），保留旧条目`,
        );
        apps.push(normalizeCuratedApp(oldApp, item.sourceURL));
      } else {
        console.warn(
          `警告：精选 ${item.bundleIdentifier} 拉取失败（${err.message}），且无旧条目可保留`,
        );
      }
    }
  }

  // Alxa 置顶（其余保持 config 顺序）。
  const altIndex = apps.findIndex(
    (a) => repoKeyFromURL(a.sourceURL) === ALTBRIDGE_REPO || a.name === "Alxa" || a.name === "AltBridge",
  );
  if (altIndex > 0) apps.unshift(apps.splice(altIndex, 1)[0]);

  // 安全闸门：Alxa 缺失或应用数缩水过多，整轮放弃、不写文件。
  if (altIndex < 0) {
    console.error("错误：Alxa 缺失，放弃本轮更新，不写文件");
    process.exit(1);
  }
  if (repoKeyFromURL(apps[0]?.sourceURL) !== ALTBRIDGE_REPO && apps[0]?.name !== "Alxa" && apps[0]?.name !== "AltBridge") {
    console.error("错误：Alxa 未置顶，放弃本轮更新，不写文件");
    process.exit(1);
  }
  if (apps.length < repos.length * 0.8) {
    console.error(
      `错误：应用数 ${apps.length} < 仓库数 ${repos.length} 的 80%，放弃本轮更新，不写文件`,
    );
    process.exit(1);
  }

  const latestDate = (app) =>
    Date.parse(app.versions?.[0]?.date ?? app.versionDate ?? "") || 0;
  const featuredApps = [
    apps[0].bundleIdentifier,
    ...apps
      .slice(1)
      .sort((a, b) => latestDate(b) - latestDate(a))
      .map((a) => a.bundleIdentifier)
      .filter((id) => id && id !== apps[0].bundleIdentifier)
      .slice(0, 4),
  ];

  const output = {
    name: config.name,
    identifier: config.identifier,
    subtitle: config.subtitle,
    description: config.description,
    iconURL: config.iconURL,
    headerURL: config.headerURL,
    website: OFFICIAL_WEBSITE,
    tintColor: normalizeTint(config.tintColor),
    featuredApps,
    apps,
    news: Array.isArray(config.news) ? config.news : [],
  };

  // 全文清洗旧用户名：精选引用拉的是线上 feed、config 字段也可能残留
  // isSuperman 字样，逐字段修正容易漏，序列化后统一归一。
  const text =
    (JSON.stringify(output, null, 2) + "\n")
      .replaceAll("isSuperman/AltBridge", "iLuxb/Alxa")
      .replaceAll("iLuxb/AltBridge", "iLuxb/Alxa")
      .replaceAll("raw.githubusercontent.com/isSuperman/", "raw.githubusercontent.com/iLuxb/");
  const summary = `应用 ${apps.length} 个（仓库 ${repos.length} + 精选 ${curated.length}，保留旧条目 ${retained}）`;
  // 应用名缓存随本轮结果落盘（即使 source.json 无变化也要写，
  // workflow 靠 icons/ 的 diff 一并提交，下轮才不重复提取）
  await saveNameCache(nextNameCache);
  if (text === existingText && outPath === sourcePath) {
    console.log(`unchanged：${summary}`);
    return;
  }
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, text);
  console.log(`wrote ${outPath}：${summary}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`错误：${err.message}`);
    process.exit(1);
  });
}
