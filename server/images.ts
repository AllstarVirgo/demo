import { config } from "./config";

// Image generation for app assets (hero images, illustrations, backgrounds).
// SiliconFlow returns a signed URL that expires after 24h, so the image is downloaded and stored.

export type Aspect = "square" | "landscape" | "portrait";

const SIZES: Record<Aspect, { width: number; height: number }> = {
  square: { width: 1024, height: 1024 },
  landscape: { width: 1024, height: 576 },
  portrait: { width: 768, height: 1024 },
};

export interface GeneratedImage {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
}

function sniffMime(b: Uint8Array): string | null {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return "image/webp";
  return null;
}

const MAX_BYTES = 4_000_000;

async function siliconflowImage(prompt: string, aspect: Aspect, signal?: AbortSignal): Promise<GeneratedImage> {
  const { width, height } = SIZES[aspect];
  const res = await fetch(`${config.siliconflow.baseUrl}/images/generations`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.SILICONFLOW_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ model: config.imageModel, prompt, image_size: `${width}x${height}`, batch_size: 1 }),
    signal: AbortSignal.any([AbortSignal.timeout(90_000), ...(signal ? [signal] : [])]),
  });
  const body = (await res.json().catch(() => ({}))) as { images?: { url?: string }[]; message?: string };
  if (!res.ok) throw new Error(`Image generation failed (HTTP ${res.status}): ${body.message ?? "unknown error"}`);
  const url = body.images?.[0]?.url;
  if (!url) throw new Error("Image generation returned no image");
  const img = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!img.ok) throw new Error(`Downloading the generated image failed (HTTP ${img.status})`);
  const bytes = new Uint8Array(await img.arrayBuffer());
  const mime = sniffMime(bytes);
  if (!mime) throw new Error("The generated file is not a PNG, JPEG or WebP image");
  if (bytes.byteLength > MAX_BYTES) throw new Error("The generated image is too large");
  return { bytes, mime, width, height };
}

/** Offline stand-in: a soft gradient SVG labelled with the prompt, so the pipeline works without a key. */
function placeholderImage(prompt: string, aspect: Aspect): GeneratedImage {
  const { width, height } = SIZES[aspect];
  let h = 0;
  for (const ch of prompt) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = h % 360;
  const label = prompt.slice(0, 40).replace(/[<>&"]/g, "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 70% 88%)"/><stop offset="1" stop-color="hsl(${(hue + 60) % 360} 60% 72%)"/></linearGradient></defs>
<rect width="100%" height="100%" fill="url(#g)"/>
<text x="50%" y="50%" text-anchor="middle" font-family="sans-serif" font-size="${Math.round(width / 28)}" fill="rgba(0,0,0,.45)">${label}</text></svg>`;
  return { bytes: new TextEncoder().encode(svg), mime: "image/svg+xml", width, height };
}

export async function generateImage(prompt: string, aspect: Aspect, signal?: AbortSignal): Promise<GeneratedImage> {
  return config.llmProvider === "siliconflow" ? siliconflowImage(prompt, aspect, signal) : placeholderImage(prompt, aspect);
}
