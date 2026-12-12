import { hasCleanLabel, isHttpUrl, report, signal } from "./runtime.mjs";

const searchOrigin = "https://www.kuaishou.com";

function isSearchResponse(response) {
  const url = new URL(response.url());
  return url.origin === searchOrigin && url.pathname === "/rest/v/search/feed";
}

async function waitForFeed(page, action, timeout = 15_000) {
  const [response] = await Promise.all([
    page.waitForResponse(isSearchResponse, { timeout }),
    action(),
  ]);
  if (!response.ok()) {
    return { error_msg: `HTTP ${response.status()}` };
  }
  return response.json();
}

function isVideoFeed(feed) {
  return feed?.result === 1 && Array.isArray(feed.feeds);
}

async function signInIfAvailable(page) {
  const login = page.getByRole("button", { name: /立即\s*登录/ }).first();
  const qrCode = page.locator(
    "[class*='qrcode'] img:visible, img[alt*='二维码']:visible, " +
    "[class*='qrcode'] canvas:visible, canvas[class*='qrcode']:visible",
  ).first();
  if (!(await qrCode.isVisible())) {
    if (!(await login.isVisible())) {
      return false;
    }
    await login.click({ timeout: 10_000 });
  }

  await page.bringToFront();
  report("login");
  try {
    await qrCode.waitFor({ state: "visible", timeout: 30_000 });
    await qrCode.waitFor({ state: "hidden", timeout: 240_000 });
    await login.waitFor({ state: "hidden", timeout: 15_000 });
  } catch (error) {
    if (error.name === "TimeoutError") {
      throw new Error("未等到快手扫码登录完成，请重新运行后在 Chrome 窗口扫码");
    }
    throw error;
  }
  return true;
}

async function addVideoRecords(records, feed, count, acceptVideo) {
  const photos = feed.feeds.slice().sort((a, b) =>
    Number(hasCleanLabel(b.photo?.caption)) - Number(hasCleanLabel(a.photo?.caption)));
  for (const { photo } of photos) {
    signal.throwIfAborted();
    const title = photo?.caption?.trim();
    if (!title || !photo.id || !isHttpUrl(photo.coverUrl) || records.has(photo.id)) {
      continue;
    }
    const alternatives = Array.isArray(photo.photoUrls) ? photo.photoUrls : [];
    const playUrl = [photo.photoUrl, ...alternatives.map((item) => item?.url ?? item)].find(isHttpUrl);
    if (!playUrl) {
      continue;
    }

    const record = {
      video_id: photo.id,
      title,
      video_play_url: playUrl,
      video_cover_url: photo.coverUrl,
      video_url: `${searchOrigin}/short-video/${encodeURIComponent(photo.id)}`,
    };
    if (acceptVideo && !(await acceptVideo(record, { width: photo.width, height: photo.height }))) {
      continue;
    }
    records.set(photo.id, record);
    report("found", { count: records.size });
    if (records.size === count) {
      break;
    }
  }
}

export async function searchKuaishouVideos(page, keyword, count, acceptVideo) {
  const searchUrl = `${searchOrigin}/search/${encodeURIComponent(keyword)}`;
  const navigateToSearch = () => page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 25_000 });
  const reloadSearch = () => waitForFeed(page, () => page.reload({ waitUntil: "domcontentloaded", timeout: 25_000 }));
  let feed;
  try {
    feed = await waitForFeed(page, navigateToSearch);
  } catch (error) {
    if (error.name !== "TimeoutError") {
      throw error;
    }
  }
  const signedInOnFirstPage = !isVideoFeed(feed) && await signInIfAvailable(page);
  if (signedInOnFirstPage) {
    feed = await reloadSearch();
  }
  if (!isVideoFeed(feed)) {
    throw new Error(feed?.error_msg || "没有收到快手的视频搜索结果，请查看 Chrome 搜索页后重试");
  }

  const records = new Map();
  const seenCursors = new Set();
  let signedIn = signedInOnFirstPage;
  let reason = "搜索结果已结束，或剩余作品缺少播放地址或封面";
  while (true) {
    signal.throwIfAborted();
    await addVideoRecords(records, feed, count, acceptVideo);
    const cursor = feed.pcursor;
    if (records.size >= count || !cursor || cursor === "no_more" || seenCursors.has(cursor) || feed.feeds.length === 0) {
      break;
    }
    seenCursors.add(cursor);
    try {
      feed = await waitForFeed(page, () => page.locator(".wb-content").evaluate((content) => {
        content.scrollTo({ top: content.scrollHeight, behavior: "instant" });
      }, undefined, { timeout: 10_000 }), 10_000);
      if (!isVideoFeed(feed) && !signedIn && await signInIfAvailable(page)) {
        signedIn = true;
        seenCursors.clear();
        feed = await reloadSearch();
      }
    } catch (error) {
      reason = `获取下一页失败：${error.message.split("\n")[0]}`;
      break;
    }
    if (!isVideoFeed(feed)) {
      reason = feed?.error_msg || "快手未返回下一页视频结果";
      break;
    }
  }
  return { records: [...records.values()], reason };
}
