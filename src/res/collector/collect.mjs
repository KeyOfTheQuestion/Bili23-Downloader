import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { searchBilibiliVideos } from "./bilibili.mjs";
import { searchKuaishouVideos } from "./kuaishou.mjs";
import { searchWeiboVideos } from "./weibo.mjs";
import { exportBatch } from "./export.mjs";
import { cancel, isLandscapeFrame, report, run, signal } from "./runtime.mjs";

async function verifyLandscape(url) {
  try {
    const { stdout } = await run("ffprobe", [
      "-v", "error", "-rw_timeout", "7000000", "-protocol_whitelist", "http,https,tcp,tls",
      "-select_streams", "V:0",
      "-show_entries", "stream=width,height,sample_aspect_ratio:stream_tags=rotate:stream_side_data=rotation",
      "-of", "json", url,
    ], { timeout: 12_000 });
    return isLandscapeFrame(JSON.parse(stdout).streams?.[0]);
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

async function landscapeFilter() {
  try {
    await run("ffprobe", ["-version"], { timeout: 5_000 });
  } catch (error) {
    throw new Error("横屏校验需要 ffprobe，请检查工具是否可以运行", { cause: error });
  }

  const checked = new Map();
  return (record, size = {}) => {
    const url = new URL(record.video_play_url);
    const template = url.searchParams.get("template")?.match(/^(\d+)x(\d+)(?:\.|$)/);
    const width = Number(size.width) || Number(template?.[1]);
    const height = Number(size.height) || Number(template?.[2]);
    if (width > 0 && height > 0 && width < height) {
      return false;
    }
    if (!checked.has(url.href)) {
      checked.set(url.href, verifyLandscape(url.href));
    }
    return checked.get(url.href);
  };
}

async function collect({ platform, keyword, count, landscapeOnly, profiles, python }) {
  const browserKey = { "B站": "bili", "快手": "ks", "微博": "wb" }[platform];
  if (!browserKey || !keyword.trim() || !Number.isSafeInteger(count) || count < 1) {
    throw new Error("请选择平台、输入关键词和正整数条数");
  }
  const acceptVideo = landscapeOnly && platform !== "B站" ? await landscapeFilter() : undefined;
  // Playwright's Python wheel ships a matching Node runtime and browser driver.
  const require = createRequire(import.meta.url);
  const { chromium } = require(join(dirname(process.execPath), "package"));
  const profile = join(profiles, browserKey);
  await mkdir(profile, { recursive: true, mode: 0o700 });
  signal.throwIfAborted();
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chrome", headless: false, viewport: { width: 1280, height: 900 },
  });
  const close = () => context.close().catch(() => {});
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const page = context.pages()[0] ?? await context.newPage();
    if (platform === "B站") {
      return await searchBilibiliVideos(page, keyword, count, {
        python, scratch: process.cwd(), acceptFrame: landscapeOnly ? isLandscapeFrame : undefined,
      });
    }
    const search = platform === "微博" ? searchWeiboVideos : searchKuaishouVideos;
    return await search(page, keyword, count, acceptVideo);
  } finally {
    signal.removeEventListener("abort", close);
    await context.close();
  }
}

async function main() {
  const options = JSON.parse(process.argv[2]);
  const result = await collect(options);
  signal.throwIfAborted();
  if (!result.records.length) {
    throw new Error(result.reason);
  }
  report("saving", { count: result.records.length });
  const batch = await exportBatch(result, options);
  const reason = result.records.length < options.count ? result.reason : "";
  report("done", { ...batch, reason });
}

// Closing the input channel cancels downloads and the browser on stop or parent exit.
process.stdin.once("end", cancel);
process.stdin.resume();
try {
  await main();
} catch (error) {
  if (!signal.aborted) {
    report("error", { message: error.message.split("\n")[0] });
    process.exitCode = 1;
  }
} finally {
  process.stdin.destroy();
}
