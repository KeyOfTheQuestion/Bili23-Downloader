import { hasCleanLabel, report, signal } from "./runtime.mjs";

const searchOrigin = "https://s.weibo.com";
const loginOrigin = "https://passport.weibo.com";
const playerSelector = "#pl_feed_main a.WB_video_h5";

async function waitForSearchOrLogin(page) {
  await page.waitForFunction(() => (
    location.hostname === "passport.weibo.com" && location.pathname === "/sso/signin"
  ) || (location.hostname === "s.weibo.com" && document.querySelector("#pl_feed_main")), undefined, {
    timeout: 20_000,
  });
}

async function openSearchPage(page, url) {
  const requested = new URL(url);
  const isRequestedSearch = () => {
    const current = new URL(page.url());
    return current.origin === searchOrigin && current.pathname === requested.pathname
      && current.searchParams.get("q") === requested.searchParams.get("q")
      && (current.searchParams.get("page") || "1") === (requested.searchParams.get("page") || "1");
  };
  const navigate = () => page.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 });
  await navigate();
  await waitForSearchOrLogin(page);
  if (isRequestedSearch()) {
    return;
  }
  if (new URL(page.url()).origin !== loginOrigin) {
    throw new Error("微博没有打开指定关键词的搜索结果");
  }

  await page.getByText(/扫描二维码登录|扫码登录/).first().waitFor({ state: "visible", timeout: 15_000 });
  await page.bringToFront();
  report("login");
  try {
    await page.waitForURL((current) => ["s.weibo.com", "www.weibo.com", "weibo.com"].includes(current.hostname), {
      timeout: 240_000,
    });
  } catch (error) {
    if (error.name === "TimeoutError") {
      throw new Error("未等到微博扫码登录完成，请重新运行后在 Chrome 窗口扫码");
    }
    throw error;
  }

  if (!isRequestedSearch()) {
    await navigate();
  }
  await waitForSearchOrLogin(page);
  if (!isRequestedSearch()) {
    throw new Error("扫码后微博仍要求登录，请确认手机上的登录操作已完成");
  }
}

async function readSearchPage(page) {
  if (await page.locator(playerSelector).count() > 0) {
    try {
      await page.waitForFunction(() => {
        const media = document.querySelectorAll("#pl_feed_main .media-video-a");
        return [...media].some((item) => item.querySelector("video[src]") && item.querySelector(".wbpv-poster"));
      }, undefined, { timeout: 8_000 });
    } catch (error) {
      if (error.name !== "TimeoutError") {
        throw error;
      }
    }
  }

  return page.evaluate((selector) => {
    const records = [];
    for (const link of document.querySelectorAll(selector)) {
      const card = link.closest(".card-comment, .content");
      const media = link.closest(".media-video-a");
      const video = media?.querySelector("video");
      const poster = media?.querySelector(".wbpv-poster");
      const playUrl = video?.currentSrc || video?.src;
      const coverUrl = poster && getComputedStyle(poster).backgroundImage.match(/^url\(["']?(.*?)["']?\)$/)?.[1];
      const postUrl = [...card?.querySelectorAll("a[href]") ?? []].map((item) => item.href)
        .find((url) => /^https?:\/\/(?:www\.)?weibo\.com\/\d+\/[a-z\d]+(?:[?#]|$)/i.test(url));
      if (!card || !playUrl || !/^https?:\/\//i.test(playUrl) || !/\.mp4$/i.test(new URL(playUrl).pathname)
          || !coverUrl || !/^https?:\/\//i.test(coverUrl) || !postUrl) {
        continue;
      }

      const caption = [...card.querySelectorAll("p.txt")].find((item) => item.getClientRects().length > 0);
      const text = caption?.innerText.replace(/\u200B/g, "").trim() ?? "";
      const videoLabel = [...caption?.querySelectorAll("a") ?? []].findLast((item) => /的微博视频$/.test(item.innerText.trim()))
        ?.innerText.trim();
      const postText = videoLabel && text.endsWith(videoLabel) ? text.slice(0, -videoLabel.length) : text;
      const title = [...(postText.trim() || videoLabel || "").replace(/\s+/g, " ")].slice(0, 120).join("");
      if (!title) {
        continue;
      }

      const post = new URL(postUrl);
      records.push({
        video_id: link.innerText.match(/fid=1034:(\d+)/)?.[1] ?? post.pathname.split("/").at(-1),
        title,
        video_play_url: playUrl,
        video_cover_url: coverUrl,
        video_url: `${post.origin}${post.pathname}`,
      });
    }
    const next = [...document.querySelectorAll("#pl_feed_main a.next[href]")]
      .find((link) => link.getClientRects().length > 0)?.href;
    return { records, next };
  }, playerSelector);
}

export async function searchWeiboVideos(page, keyword, count, acceptVideo) {
  const firstPage = new URL("/video", searchOrigin);
  firstPage.searchParams.set("q", keyword);
  const records = new Map();
  const visited = new Set();
  let url = firstPage.href;
  let reason = "微博搜索结果已结束，或剩余作品缺少原帖、封面或 MP4 地址";

  while (url && records.size < count && !visited.has(url)) {
    signal.throwIfAborted();
    visited.add(url);
    try {
      await openSearchPage(page, url);
      const result = await readSearchPage(page);
      result.records.sort((a, b) => Number(hasCleanLabel(b.title)) - Number(hasCleanLabel(a.title)));
      for (const record of result.records) {
        signal.throwIfAborted();
        if (!records.has(record.video_id) && (!acceptVideo || await acceptVideo(record))) {
          records.set(record.video_id, record);
          report("found", { count: records.size });
        }
        if (records.size === count) {
          break;
        }
      }
      const next = result.next && new URL(result.next);
      url = next && next.origin === searchOrigin && next.pathname === "/video" && next.searchParams.get("q") === keyword
        ? next.href : null;
    } catch (error) {
      if (records.size === 0) {
        throw error;
      }
      reason = `微博翻页中断：${error.message.split("\n")[0]}`;
      break;
    }
  }
  return { records: [...records.values()], reason };
}
