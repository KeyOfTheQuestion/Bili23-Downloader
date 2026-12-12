import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hasCleanLabel, isHttpUrl, report, run, signal } from "./runtime.mjs";

const searchOrigin = "https://search.bilibili.com";
const watchOrigin = "https://www.bilibili.com";
const titleSelector = 'a[href*="/video/BV"] h3';
const loginEntry = ".header-avatar-unlogin-entry:visible, .go-login-btn:visible";
const scanCode = ".login-scan-box img:visible, .login-scan-box canvas:visible";

function compactText(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

async function siteCookies(page) {
  return (await page.context().cookies()).filter((cookie) => /(^|\.)bilibili\.com$/i.test(cookie.domain));
}

function isSignedIn(cookies) {
  return cookies.some((cookie) => cookie.name === "SESSDATA" && cookie.value);
}

async function waitForLogin(page) {
  const qr = page.locator(scanCode).first();
  if (!(await qr.isVisible())) {
    const entry = page.locator(loginEntry).first();
    if (!(await entry.isVisible())) {
      await page.goto(watchOrigin, { waitUntil: "domcontentloaded", timeout: 25_000 });
    }
    await entry.click({ timeout: 10_000 });
    if (!(await qr.isVisible())) {
      const immediateLogin = page.locator(".login-panel-popover .login-btn:visible").first();
      if (await immediateLogin.isVisible()) {
        await immediateLogin.click({ timeout: 8_000 });
      }
    }
    await qr.waitFor({ state: "visible", timeout: 12_000 });
  }

  await page.bringToFront();
  report("login");
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const cookies = await siteCookies(page);
    if (isSignedIn(cookies)) {
      return cookies;
    }
    await delay(1_000);
  }
  throw new Error("未等到 B 站扫码登录完成，请重新运行后在 Chrome 窗口扫码");
}

async function openSearch(page, keyword) {
  const search = new URL("/all", searchOrigin);
  search.searchParams.set("keyword", keyword);
  const response = await page.goto(search.href, { waitUntil: "domcontentloaded", timeout: 25_000 });
  if (response && !response.ok()) {
    throw new Error(`B 站搜索页返回 HTTP ${response.status()}`);
  }
  await page.waitForFunction(([titles, qr]) => (
    document.querySelector(titles)
    || [...document.querySelectorAll(qr)].some((element) => element.getClientRects().length > 0)
    || /没有找到|未找到相关|暂无相关|没有相关|登录后(?:才能|才可|查看搜索)/.test(document.body.innerText)
  ), [titleSelector, ".login-scan-box img, .login-scan-box canvas"], { timeout: 15_000 });
}

async function readResults(page) {
  const links = await page.locator(titleSelector).evaluateAll((headings) => headings.map((heading) => ({
    url: heading.closest("a")?.href,
    title: heading.textContent.trim(),
  })));
  const results = new Map();
  for (const { url, title } of links) {
    if (!url || !title) {
      continue;
    }
    const link = new URL(url);
    const id = link.pathname.match(/^\/video\/(BV[a-zA-Z\d]+)\/?$/)?.[1];
    if (link.origin === watchOrigin && id && !results.has(id)) {
      results.set(id, { id, title, url: `${watchOrigin}/video/${id}/` });
    }
  }
  return [...results.values()];
}

export function selectTracks(formats, landscapeOnly) {
  const usable = (formats ?? []).filter((format) => !format.has_drm && isHttpUrl(format.url)
    && /^[a-zA-Z\d_.-]+$/.test(format.format_id ?? ""));
  const audio = usable.filter((format) => format.vcodec === "none" && format.acodec && format.acodec !== "none")
    .sort((a, b) => Number(b.ext === "m4a") - Number(a.ext === "m4a") || (b.abr ?? 0) - (a.abr ?? 0))[0];
  const video = usable.filter((format) => format.ext === "mp4" && format.vcodec !== "none"
      && (!landscapeOnly || !format.width || !format.height || format.width > format.height))
    .sort((a, b) => Number(hasCleanLabel(b.format_note ?? "")) - Number(hasCleanLabel(a.format_note ?? ""))
      || (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0)
      || Number(/^avc/.test(b.vcodec)) - Number(/^avc/.test(a.vcodec)) || (b.tbr ?? 0) - (a.tbr ?? 0))[0];
  if (!video) {
    return null;
  }
  return { video, audio: video.acodec === "none" ? audio : undefined };
}

async function inspectMp4(file, acceptFrame, expectAudio) {
  const { stdout } = await run("ffprobe", [
    "-v", "error",
    "-show_entries", "stream=codec_type,width,height,sample_aspect_ratio:stream_tags=rotate:stream_side_data=rotation:format=format_name",
    "-of", "json", file,
  ], { timeout: 12_000 });
  const { streams, format } = JSON.parse(stdout);
  const video = streams?.find((stream) => stream.codec_type === "video");
  return !!video?.width && !!video.height && format?.format_name?.split(",").includes("mp4")
    && (!acceptFrame || acceptFrame(video)) && (!expectAudio || streams.some((stream) => stream.codec_type === "audio"));
}

export async function searchBilibiliVideos(page, keyword, count, { python, scratch, acceptFrame }) {
  const extractorArgs = ["-I", "-m", "yt_dlp", "--ignore-config", "--no-plugin-dirs", "--no-playlist",
    "--socket-timeout", "12", "--retries", "2", "--extractor-retries", "1"];
  const cookiesFile = join(scratch, "bilibili-cookies.txt");
  let loggedIn = false;
  const setCookies = async (cookies) => {
    if (isSignedIn(cookies)) {
      const rows = cookies.map((cookie) => [cookie.domain, cookie.domain.startsWith(".") ? "TRUE" : "FALSE",
        cookie.path, cookie.secure ? "TRUE" : "FALSE", Math.max(Math.floor(cookie.expires), 0),
        cookie.name, cookie.value].join("\t"));
      await writeFile(cookiesFile, `# Netscape HTTP Cookie File\n${rows.join("\n")}\n`, { mode: 0o600 });
      loggedIn = true;
    }
  };
  const extract = async (args, timeout) => run(python, [...extractorArgs,
    ...(loggedIn ? ["--cookies", cookiesFile] : []), ...args], { timeout, maxBuffer: 12 * 1024 * 1024 });

  try {
    await Promise.all([
      extract(["--version"], 8_000),
      run("ffmpeg", ["-version"], { timeout: 5_000 }),
      run("ffprobe", ["-version"], { timeout: 5_000 }),
    ]);
  } catch {
    throw new Error("B 站采集需要 yt-dlp、FFmpeg 和 ffprobe，请检查采集环境");
  }
  await setCookies(await siteCookies(page));

  const records = [];
  const localMp4ById = new Map();
  const seen = new Set();
  const visitedPages = new Set();
  let loginAttempted = false;
  let failed = 0;
  let reason = "B 站搜索已结束，或剩余作品的公开片源、封面或画幅不符合要求。";

  const metadataFor = async (url) => {
    const args = ["--skip-download", "--dump-single-json", url];
    try {
      return await extract(args, 35_000);
    } catch (error) {
      const detail = error.stderr ?? "";
      if (loggedIn || loginAttempted || !/login required|log in|sign in|登录/i.test(detail)
          || /premium|private|purchase|DRM/i.test(detail)) {
        throw error;
      }
      loginAttempted = true;
      const searchUrl = page.url();
      await setCookies(await waitForLogin(page));
      if (page.url() !== searchUrl) {
        await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 25_000 });
      }
      return extract(args, 35_000);
    }
  };

  const capture = async (candidates, supplemental = false) => {
    for (const candidate of [...candidates].sort((a, b) => Number(hasCleanLabel(b.title)) - Number(hasCleanLabel(a.title)))) {
      signal.throwIfAborted();
      if (records.length === count) {
        break;
      }
      const { id, url, title } = candidate;
      if (seen.has(id) || (supplemental && !hasCleanLabel(title))) {
        continue;
      }

      let raw;
      try {
        raw = supplemental ? await extract(["--skip-download", "--dump-single-json", url], 35_000) : await metadataFor(url);
      } catch (error) {
        if (!error.stderr && loginAttempted && !loggedIn) {
          throw error;
        }
        failed++;
        continue;
      }
      const metadata = JSON.parse(raw.stdout);
      if (supplemental && ![metadata.title, metadata.description, ...(metadata.tags ?? [])]
        .some((text) => typeof text === "string" && compactText(text).includes(compactText(keyword)))) {
        continue;
      }
      seen.add(id);
      const tracks = selectTracks(metadata.formats, !!acceptFrame);
      if (!tracks || !isHttpUrl(metadata.thumbnail)) {
        continue;
      }

      const { video, audio } = tracks;
      const formatId = audio ? `${video.format_id}+${audio.format_id}` : video.format_id;
      const info = join(scratch, `${id}.json`);
      const mp4 = join(scratch, `${id}.mp4`);
      await writeFile(info, raw.stdout, { mode: 0o600 });
      try {
        await extract(["--load-info-json", info, "-f", formatId, "--merge-output-format", "mp4",
          "--no-progress", "-o", join(scratch, `${id}.%(ext)s`)], 240_000);
        if (!(await inspectMp4(mp4, acceptFrame, !!audio || Boolean(video.acodec && video.acodec !== "none")))) {
          continue;
        }
      } catch {
        failed++;
        continue;
      }

      const labeledClean = hasCleanLabel(video.format_note ?? "") || hasCleanLabel(metadata.title ?? title);
      records.push({
        video_id: id,
        title: metadata.title?.trim() || title,
        video_play_url: video.url,
        ...(audio ? { audio_play_url: audio.url } : {}),
        video_cover_url: metadata.thumbnail,
        video_url: url,
        ...(labeledClean ? { watermark_hint: "来源标注无水印" } : {}),
      });
      localMp4ById.set(id, mp4);
      report("found", { count: records.length });
    }
  };

  if (!hasCleanLabel(keyword) && compactText(keyword)) {
    let supplemental = [];
    try {
      await openSearch(page, `${keyword} 无水印`);
      supplemental = await readResults(page);
    } catch (error) {
      signal.throwIfAborted();
      report("warning", { message: `无水印补充搜索失败，继续常规搜索。${error.message.split("\n")[0]}` });
    }
    await capture(supplemental, true);
  }

  try {
    if (records.length < count) {
      await openSearch(page, keyword);
      const loginGate = page.locator(scanCode).first();
      if (!loggedIn && (await loginGate.isVisible()
        || await page.getByText(/登录后(?:才能|才可|查看搜索)/).first().isVisible())) {
        loginAttempted = true;
        await setCookies(await waitForLogin(page));
        await openSearch(page, keyword);
      }
    }

    while (records.length < count) {
      signal.throwIfAborted();
      const candidates = await readResults(page);
      const fingerprint = candidates.map((candidate) => candidate.id).join(" ");
      if (!fingerprint || visitedPages.has(fingerprint)) {
        break;
      }
      visitedPages.add(fingerprint);
      await capture(candidates);
      const next = page.getByRole("button", { name: "下一页", exact: true });
      if (records.length === count || !(await next.isVisible()) || !(await next.isEnabled())) {
        break;
      }
      const first = await page.locator(titleSelector).first().evaluate((heading) => heading.closest("a").href);
      await next.click({ timeout: 10_000 });
      await page.waitForFunction(([selector, previous]) => {
        const href = document.querySelector(selector)?.closest("a")?.href;
        return href && href !== previous;
      }, [titleSelector, first], { timeout: 15_000 });
    }
  } catch (error) {
    if (!records.length) {
      throw error;
    }
    reason = `B 站采集提前结束：${error.message.split("\n")[0]}`;
  }
  if (failed) {
    reason += ` 有 ${failed} 条作品的片源获取或下载失败。`;
  }
  return { records, localMp4ById, reason };
}
