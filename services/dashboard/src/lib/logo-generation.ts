/**
 * Site logo / footer-logo / favicon image generation (OpenAI, Gemini
 * fallback). Moved verbatim out of `src/actions/wizard.ts` so the
 * session-free site-create core (`lib/site-create.ts`) can use it.
 * Deliberately NOT a `"use server"` file: every export of one becomes a
 * public server action, and these call paid image APIs.
 */
import sharp from "sharp";
import { removeBackground } from "@/lib/remove-background";
import { buildLogoPrompt, isDarkColor } from "@/lib/logo-prompt";
import { editOpenAIImage, generateOpenAIImage } from "@/lib/openai-image";
import { logoMedianContrast } from "@/lib/logo-contrast";

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

// ---------------------------------------------------------------------------
// Gemini logo generation (internal helper)
// ---------------------------------------------------------------------------

const GEMINI_IMAGE_MODEL = "gemini-3.1-flash-image-preview";

const OPENAI_LOGO_MODEL = "gpt-image-2.5-sunburst";

/** Optional personality cues for the logo prompt (each left out when missing). */
export interface LogoCues {
  tagline?: string | null;
  topics?: string[];
  tone?: string | null;
}

export interface GeneratedLogo {
  png: Buffer;
  /** Which image model made it — shown to the user and logged. */
  model: string;
  /** WCAG median contrast against the header (OpenAI logos only; null when not measured). */
  contrast: number | null;
}

/**
 * CloudGrid's nginx gateway cuts a request at ~60 s, so every logo server action stays well inside that:
 * one OpenAI call per step (each capped below), and a fallback only when there's still time for it.
 */
const OPENAI_LOGO_TIMEOUT_MS = 45_000;
const OPENAI_EDIT_TIMEOUT_MS = 50_000;
/** A fallback (Gemini, ~20 s) only starts when the first attempt failed this fast. */
const FALLBACK_BUDGET_MS = 25_000;

/** Trim/resize/compress an image; already-transparent images keep their pixels (see removeBackground). */
async function tidyLogo(png: Buffer): Promise<Buffer> {
  try {
    return await removeBackground(png);
  } catch {
    return png;
  }
}

async function openAILogo(openaiKey: string, prompt: string): Promise<Buffer | null> {
  const png = await generateOpenAIImage({
    apiKey: openaiKey,
    model: OPENAI_LOGO_MODEL,
    size: "1536x1024",
    background: "transparent",
    quality: "high",
    // ~30 s measured; capped so the request ends inside the gateway's ~60 s.
    timeoutMs: OPENAI_LOGO_TIMEOUT_MS,
    prompt,
  });
  return png ? tidyLogo(png) : null;
}

/**
 * Site logo: OpenAI gpt-image-2.5-sunburst (transparent PNG), else today's Gemini path. One OpenAI call;
 * the logo's contrast against the header is measured and returned so the caller can ask for a retry
 * (`retryForContrast` adds a "much stronger contrast" instruction) in a separate request.
 */
export async function generateLogo(
  siteName: string,
  vertical: string,
  audience?: string,
  headerBg?: string,
  colors?: Record<string, string>,
  options: { retryForContrast?: boolean } & LogoCues = {},
): Promise<GeneratedLogo | null> {
  const cues: LogoCues = { tagline: options.tagline, topics: options.topics, tone: options.tone };
  const started = Date.now();
  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey) {
    const header = headerBg ?? "#1a1a2e";
    const base = buildLogoPrompt({ siteName, vertical, audience, headerBg, colors, transparentOutput: true, ...cues });
    const prompt = options.retryForContrast
      ? `${base}\n\nThe previous attempt was too faint on the ${header} header (its colours were too close in brightness). Use much stronger contrast this time.`
      : base;
    const png = await openAILogo(openaiKey, prompt);
    if (png) {
      const contrast = await logoMedianContrast(png, header).catch(() => null);
      console.log(`[wizard] logo by ${OPENAI_LOGO_MODEL} (contrast ${contrast?.toFixed(1) ?? "?"}:1 on ${header}${options.retryForContrast ? ", contrast retry" : ""})`);
      return { png, model: OPENAI_LOGO_MODEL, contrast };
    }
    if (Date.now() - started > FALLBACK_BUDGET_MS) {
      console.warn("[wizard] OpenAI logo failed too late for a Gemini fallback inside the gateway timeout");
      return null;
    }
    console.warn("[wizard] OpenAI logo failed — falling back to Gemini");
  }
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) return null;
  const png = await generateLogoWithGemini(geminiKey, siteName, vertical, audience, headerBg, colors, cues);
  if (png) console.log(`[wizard] logo by ${GEMINI_IMAGE_MODEL}`);
  return png ? { png, model: GEMINI_IMAGE_MODEL, contrast: null } : null;
}

/** Footer variant: the same logo recoloured for the opposite-contrast footer (OpenAI edit, else Gemini). */
export async function generateFooterLogo(sourceLogo: Buffer, footerBg: string): Promise<Buffer | null> {
  const started = Date.now();
  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey) {
    const png = await editOpenAIImage({
      apiKey: openaiKey,
      model: OPENAI_LOGO_MODEL,
      image: sourceLogo,
      size: "1536x1024",
      background: "transparent",
      quality: "high",
      timeoutMs: OPENAI_EDIT_TIMEOUT_MS,
      prompt: footerRecolorPrompt(footerBg, true),
    });
    if (png) return tidyLogo(png);
    if (Date.now() - started > FALLBACK_BUDGET_MS) {
      console.warn("[wizard] OpenAI footer logo failed too late for a Gemini fallback");
      return null;
    }
    console.warn("[wizard] OpenAI footer logo failed — falling back to Gemini");
  }
  const geminiKey = process.env.GEMINI_API_KEY;
  return geminiKey ? recolorLogoForBackground(geminiKey, sourceLogo, footerBg) : null;
}

/**
 * Favicon: an OpenAI edit of the logo into a simplified, bold square mark (no text) that reads at 16px.
 * Returns null when it can't be made — callers then crop the icon out of the logo (extractFaviconFromLogo).
 */
export async function generateFavicon(sourceLogo: Buffer): Promise<Buffer | null> {
  const openaiKey = process.env.OPENAI_API_KEY;
  if (!openaiKey) return null;
  const png = await editOpenAIImage({
    apiKey: openaiKey,
    model: OPENAI_LOGO_MODEL,
    image: sourceLogo,
    size: "1024x1024",
    background: "transparent",
    quality: "high",
    timeoutMs: OPENAI_EDIT_TIMEOUT_MS,
    prompt: `Turn this logo into a website FAVICON (browser-tab icon).
• Keep ONLY the icon / mascot from the logo — remove all text and letters.
• SIMPLIFY it into a bold, flat mark: few shapes, thick strokes, no fine detail, so it stays recognisable at 16×16 pixels.
• Keep the same character/symbol and the logo's main colours; add a strong dark outline so it reads on both light and dark browser tabs.
• Fill most of the square canvas, centred, with only a little padding.
• Fully TRANSPARENT background. No glow, no drop shadow, no outer halo, no backdrop shape.`,
  });
  if (!png) return null;
  try {
    return await sharp(png)
      .trim()
      .resize(180, 180, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png({ palette: true, quality: 80 })
      .toBuffer();
  } catch {
    return png;
  }
}

async function generateLogoWithGemini(
  apiKey: string,
  siteName: string,
  vertical: string,
  audience?: string,
  headerBg?: string,
  colors?: Record<string, string>,
  cues: LogoCues = {},
): Promise<Buffer | null> {
  const prompt = buildLogoPrompt({ siteName, vertical, audience, headerBg, colors, transparentOutput: false, ...cues });

  try {
    // EC-8: 15s timeout prevents the entire action from hanging if Gemini
    // is slow or unresponsive. On timeout, the catch block returns null
    // (non-fatal — site works fine without a logo).
    const url = `${GEMINI_API_BASE}/${GEMINI_IMAGE_MODEL}:generateContent?key=${apiKey}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
      }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!response.ok) {
      console.warn(`[wizard] Logo generation failed: ${response.status}`);
      return null;
    }

    const data = (await response.json()) as {
      candidates?: Array<{
        content: {
          parts: Array<{
            inlineData?: { mimeType: string; data: string };
            text?: string;
          }>;
        };
      }>;
    };

    const imagePart = data.candidates?.[0]?.content.parts.find(
      (p) => p.inlineData
    );
    if (!imagePart?.inlineData) {
      console.warn("[wizard] No image in Gemini response");
      return null;
    }

    const raw = Buffer.from(imagePart.inlineData.data, "base64");
    // EC-9: Use original image if removeBackground throws.
    try {
      return await removeBackground(raw);
    } catch (bgErr) {
      console.warn("[wizard] removeBackground failed, using original image:", bgErr);
      return raw;
    }
  } catch (err) {
    console.warn("[wizard] Logo generation error:", err);
    return null;
  }
}

/** Recolour prompt for the footer variant; `transparentOutput` for OpenAI, solid canvas for Gemini. */
function footerRecolorPrompt(targetBg: string, transparentOutput: boolean): string {
  const dark = isDarkColor(targetBg);
  const canvas = transparentOutput
    ? `BACKGROUND:
• Fully TRANSPARENT background — the logo will sit on a solid ${targetBg} website footer. No glow, no drop shadow, no outer halo, no backdrop shape.`
    : `CANVAS:
• Render on a solid uniform ${targetBg} background, edge to edge. No textures, gradients, patterns, or drop shadows. (This solid background will be stripped to transparency in post-processing.)`;
  return `Recolor this exact logo so it is clearly visible on a solid ${targetBg} background (${dark ? "DARK" : "LIGHT"}).

CRITICAL — keep the design 100% IDENTICAL to the source image:
• Same icon, mascot, or character — same pose, same details.
• Same composition, layout, and proportions.
• Same typography and exact same brand-name spelling.
• Same level of detail and line weight.
The ONLY thing changing is the COLOR of the elements.

COLOR INVERSION:
${dark
  ? "• Every currently-dark element (black outlines, dark fills, dark text) → swap to LIGHT equivalents: white, off-white, cream, or bright tints of the source color.\n• Keep colorful brand elements but lighten their tone if needed for visibility on the dark background."
  : "• Every currently-light element (white outlines, light fills, light text) → swap to DARK equivalents: black, charcoal, or rich saturated shades of the source color.\n• Keep colorful brand elements but darken their tone if needed for visibility on the light background."}

${canvas}

TEXT IN IMAGE:
• The ONLY text rendered is exactly the same brand name as the source image. Do NOT add or change any text. No hex codes, color codes, numbers, palette labels, or watermarks.`;
}

/**
 * Image-to-image recolor: pass an existing logo as input and ask Gemini to
 * produce an identical design with inverted colors for the opposite-contrast
 * background. Used to generate the footer-variant logo when header and footer
 * backgrounds invert (e.g. light header + dark footer). The source image is
 * already a transparent-background PNG produced by `generateLogoWithGemini`.
 */
async function recolorLogoForBackground(
  apiKey: string,
  sourceLogo: Buffer,
  targetBg: string,
): Promise<Buffer | null> {
  const prompt = footerRecolorPrompt(targetBg, false);

  try {
    const url = `${GEMINI_API_BASE}/${GEMINI_IMAGE_MODEL}:generateContent?key=${apiKey}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          parts: [
            { inlineData: { mimeType: "image/png", data: sourceLogo.toString("base64") } },
            { text: prompt },
          ],
        }],
        generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
      }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!response.ok) {
      console.warn(`[wizard] Logo recolor failed: ${response.status}`);
      return null;
    }

    const data = (await response.json()) as {
      candidates?: Array<{
        content: {
          parts: Array<{
            inlineData?: { mimeType: string; data: string };
            text?: string;
          }>;
        };
      }>;
    };

    const imagePart = data.candidates?.[0]?.content.parts.find((p) => p.inlineData);
    if (!imagePart?.inlineData) {
      console.warn("[wizard] No image in Gemini recolor response");
      return null;
    }

    const raw = Buffer.from(imagePart.inlineData.data, "base64");
    try {
      return await removeBackground(raw);
    } catch (bgErr) {
      console.warn("[wizard] removeBackground failed on recolor, using original:", bgErr);
      return raw;
    }
  } catch (err) {
    console.warn("[wizard] Logo recolor error:", err);
    return null;
  }
}
