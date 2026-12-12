import { constants, createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isHttpUrl, report, signal } from "./runtime.mjs";

const imageExtensions = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
  ["image/avif", "avif"],
]);

const linkFiles = [
  ["原帖地址.txt", "video_url"],
  ["视频直链.txt", "video_play_url"],
  ["音频直链.txt", "audio_play_url"],
  ["封面地址.txt", "video_cover_url"],
];

async function saveMedia(source, outputDir, relativePathFor, timeout) {
  const url = new URL(source);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("下载地址必须是 HTTP(S) 链接");
  }

  const response = await fetch(url, {
    headers: { "Accept-Encoding": "identity" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
  });
  const mediaType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const relativePath = relativePathFor(mediaType);
  if (response.status !== 200 || !relativePath || !response.body) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}，响应类型为 ${mediaType ?? "未知"}`);
  }

  const destination = join(outputDir, relativePath);
  const partial = `${destination}.partial`;
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { flags: "wx" }));
    const { size } = await stat(partial);
    const contentLength = response.headers.get("content-length");
    const encoding = response.headers.get("content-encoding");
    if (size === 0 || (contentLength !== null && (!encoding || encoding === "identity") && size !== Number(contentLength))) {
      throw new Error("文件为空或下载不完整");
    }
    await rename(partial, destination);
    return relativePath;
  } finally {
    await rm(partial, { force: true });
  }
}

async function saveLists(directory, videos) {
  await writeFile(join(directory, "videos.json"), JSON.stringify(videos, null, 2) + "\n");
  const lists = join(directory, "链接清单");
  await mkdir(lists);
  for (const [filename, field] of linkFiles) {
    const urls = videos.map((video) => video[field]).filter(isHttpUrl);
    if (urls.length > 0) {
      await writeFile(join(lists, filename), urls.join("\n") + "\n");
    }
  }
}

async function saveVideo(directory, number, video, localMp4) {
  const name = number + ".mp4";
  if (localMp4) {
    await copyFile(localMp4, join(directory, name), constants.COPYFILE_EXCL);
    return name;
  }
  return saveMedia(video.video_play_url, directory,
    (mime) => mime === "video/mp4" && name, 120_000);
}

// Publish the manifest and available link lists together, even when some media failed.
export async function exportBatch({ records, localMp4ById }, { outputRoot, platform }) {
  await mkdir(outputRoot, { recursive: true });
  const staging = await mkdtemp(join(outputRoot, ".bili23-"));
  const outputDir = join(outputRoot, platform + "-" + basename(staging).slice(-6));
  try {
    await mkdir(join(staging, "covers"));
    const videos = [];
    for (const [index, record] of records.entries()) {
      signal.throwIfAborted();
      const number = String(index + 1).padStart(3, "0");
      const [cover, video] = await Promise.allSettled([
        saveMedia(record.video_cover_url, staging, (mime) => {
          const extension = imageExtensions.get(mime);
          return extension && `covers/${number}.${extension}`;
        }, 20_000),
        saveVideo(staging, number, record, localMp4ById?.get(record.video_id)),
      ]);
      signal.throwIfAborted();
      videos.push({ ...record, cover_file: cover.value ?? null, video_file: video.value ?? null });
      report("saved", {
        number, title: record.title, cover: !!cover.value, video: !!video.value,
        error: [cover.reason, video.reason].filter(Boolean).map((error) => error.message).join(" / "),
      });
    }
    await saveLists(staging, videos);
    signal.throwIfAborted();
    await rename(staging, outputDir);
    return {
      outputDir,
      videos: videos.filter((row) => row.video_file).length,
      covers: videos.filter((row) => row.cover_file).length,
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}
