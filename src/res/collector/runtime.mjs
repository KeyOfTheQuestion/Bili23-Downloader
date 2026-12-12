import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const controller = new AbortController();
export const signal = controller.signal;

export function cancel() {
  controller.abort();
}

export function run(program, args, options) {
  signal.throwIfAborted();
  return execute(program, args, { ...options, signal, windowsHide: true });
}

// Only structured events go to Qt. Signed media URLs and cookies stay out of the log.
export function report(type, fields = {}) {
  process.stdout.write(JSON.stringify({ type, ...fields }) + "\n");
}

export function hasCleanLabel(text) {
  return /无水印|無水印|watermark[ -]?free|no[ -]?watermark/i.test(text)
    && !/[求非](?:无|無)水印|怎么|如何|教程|去水印|去除水印|壁纸|壁紙|头像|頭像/.test(text);
}

export function isHttpUrl(value) {
  return typeof value === "string" && /^https?:\/\/\S+$/i.test(value) && URL.canParse(value);
}

export function isLandscapeFrame(stream) {
  if (!stream?.width || !stream.height) {
    return false;
  }
  const [pixelWidth, pixelHeight] = (stream.sample_aspect_ratio ?? "1:1").split(":").map(Number);
  const pixelRatio = pixelWidth > 0 && pixelHeight > 0 ? pixelWidth / pixelHeight : 1;
  const displayWidth = stream.width * pixelRatio;
  const rotation = stream.side_data_list?.find((item) => item.rotation !== undefined)?.rotation
    ?? stream.tags?.rotate ?? 0;
  return Math.abs(Number(rotation)) % 180 === 90 ? stream.height > displayWidth : displayWidth > stream.height;
}
