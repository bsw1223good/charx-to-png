import { count, statsAllowed, setStatsAllowed, onStatsChange } from "./count.js";
import { convert, CharxError, LIMITS } from "./core.js";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
let req = 0,
  url = null;

// decode a JPEG/WebP/GIF/AVIF avatar with the browser and re-encode it as PNG
async function toPng(bytes, kind) {
  const type = { jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" }[kind];
  let bmp;
  try {
    bmp = await createImageBitmap(new Blob([bytes], { type }));
  } catch {
    throw new CharxError(`Your browser could not decode the ${kind.toUpperCase()} avatar.`);
  }
  if (bmp.width * bmp.height > 40e6) throw new CharxError("The avatar image is too large.");
  const c = document.createElement("canvas");
  c.width = bmp.width;
  c.height = bmp.height;
  c.getContext("2d").drawImage(bmp, 0, 0);
  bmp.close?.();
  const blob = await new Promise((r) => c.toBlob(r, "image/png"));
  if (!blob) throw new CharxError("The avatar could not be converted to PNG.");
  return new Uint8Array(await blob.arrayBuffer());
}
const safeName = (s) =>
  s
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .trim()
    .slice(0, 80) || "character";

$("file").addEventListener("change", async () => {
  const f = $("file").files[0];
  const my = ++req;
  $("out").hidden = true;
  $("status").innerHTML = "";
  if (url) {
    URL.revokeObjectURL(url);
    url = null;
  }
  if (!f) return;
  try {
    if (f.size > LIMITS.maxInput)
      throw new CharxError(`The file is larger than ${LIMITS.maxInput / 1048576} MB.`);
    $("status").innerHTML = `<div class="empty" role="status">Converting ${esc(f.name)}…</div>`;
    const r = await convert(new Uint8Array(await f.arrayBuffer()), toPng);
    if (my !== req) return;
    // make sure the PNG card actually decodes before offering it
    try {
      const bmp = await createImageBitmap(new Blob([r.bytes], { type: "image/png" }));
      bmp.close?.();
    } catch {
      throw new CharxError(
        "The PNG card could not be decoded by your browser, so it was not offered for download.",
      );
    }
    if (my !== req) return;
    url = URL.createObjectURL(new Blob([r.bytes], { type: "image/png" }));
    $("dl").href = url;
    $("dl").download = safeName(r.name) + ".png";
    $("sum").innerHTML =
      `<div><b>${esc(r.name)}</b>character</div><div><b>${r.hasLorebook ? "yes" : "no"}</b>embedded lorebook kept</div><div><b>${r.otherAssets}</b>other asset(s) not included</div><div><b>${esc(r.imageNote)}</b>image</div>`;
    $("out").hidden = false;
    $("status").innerHTML = `<div class="empty" role="status">Converted: ${esc(f.name)}</div>`;
    count("charx2png", "run-ok");
  } catch (e) {
    if (my !== req) return;
    if (url) {
      URL.revokeObjectURL(url);
      url = null;
    }
    $("out").hidden = true;
    count("charx2png", e instanceof CharxError ? "run-rejected" : "run-error");
    const detail =
      e instanceof CharxError ? e.message : "Unexpected error" + (e && e.message ? ": " + e.message : "");
    $("status").innerHTML = `<div class="error" role="alert">No PNG card was created. ${esc(detail)}</div>`;
  }
});
const statsBox = $("stats");
if (statsBox) {
  statsBox.checked = statsAllowed();
  onStatsChange((v) => {
    statsBox.checked = v;
  });
  statsBox.addEventListener("change", () => {
    setStatsAllowed(statsBox.checked);
    if (statsBox.checked) count("charx2png", "view");
  });
}
count("charx2png", "view");
