import { NextRequest, NextResponse } from "next/server";
import { bundle } from "@remotion/bundler";
import { selectComposition, renderMedia, getVideoMetadata } from "@remotion/renderer";
import { copyFile, mkdir, readFile, stat, unlink, utimes } from "fs/promises";
import { createReadStream, existsSync } from "fs";
import { Readable } from "stream";
import { join, resolve } from "path";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import type { CaptionStyleId } from "@/lib/styles";
import { createClient } from "@/lib/supabase/server";
import {
  SOURCE_BUCKET,
  uploadRender,
} from "@/lib/supabase/storage";
import { downloadToFile } from "@/lib/supabase/storage-server";
import { isDesktopMode, getLocalRendersDir, getLocalSessionsDir } from "@/lib/captora-mode";
import { reportServerEvent } from "@/lib/telemetry-server";
import { isValidProjectId, safeMediaExt } from "@/lib/pathSafety";

export const runtime = "nodejs";
// Renders involve bundling (~10–30s first call), Chromium boot, and
// frame-by-frame encoding. Give it lots of headroom.
export const maxDuration = 600;

/** Map web-side style IDs to Remotion composition IDs. All styles share
 *  BoldViral as the host — visual variants flow via the `style` prop. */
const COMPOSITION_BY_STYLE: Record<CaptionStyleId, string> = {
  "bold-viral": "BoldViral",
  "clean-medical": "CleanMedical",
  "tech-minimal": "TechMinimal",
  "captora-glow":   "BoldViral",
  "captora-shadow": "BoldViral",
  "captora":        "BoldViral",
  "ali-abdaal":     "BoldViral",
  "tiktok-top":     "BoldViral",
  "caption-bottom": "BoldViral",
  "center-power":   "BoldViral",
  "word-chips":     "BoldViral",
  "bouncy-mix":     "BoldViral",
  "kinetic-pop":    "BoldViral",
  "slide-cascade":  "BoldViral",
  "blur-reveal":    "BoldViral",
  "drop-stack":     "BoldViral",
  "rotate-flair":   "BoldViral",
  // ── Kalakar-clone templates (Phase B) — all route to BoldViral
  // composition. The actual visual differences live in CAPTION_STYLES
  // fields (color, font, glow, perWordChip, etc.); the composition
  // wrapper just sets the canvas + audio routing, which is identical.
  "hormozi":         "BoldViral",
  "mr-beast":        "BoldViral",
  "bubble-style":    "BoldViral",
  "editing-skool":   "BoldViral",
  "liquid-glass":    "BoldViral",
  "pixelated-word":  "BoldViral",
  "ziada":           "BoldViral",
  "top-up":          "BoldViral",
  "splash":          "BoldViral",
  "highlight-word":  "BoldViral",
  "kalakar":         "BoldViral",
  "kalakar-shadow":  "BoldViral",
  "named-style":     "BoldViral",
  // Cluster mode swaps in ClusterCaption inside the BoldViral shell;
  // the composition wrapper is identical, so the same host works.
  "cluster-kinetic": "BoldViral",
  // Stack mode swaps in StackCaption inside the same BoldViral shell.
  "word-pile-stack": "BoldViral",
  // Sticker stack + Neon pill both swap their own component inside the
  // same BoldViral host; the composition wrapper doesn't need to change.
  "vertical-sticker-stack": "BoldViral",
  "neon-pill-bar":          "BoldViral",
};

const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus", ".wma"]);

/**
 * Frame rate used when there's nothing to preserve (audio-only projects)
 * or when probing the source fails.
 */
const DEFAULT_FPS = 30;

/**
 * Ceiling on the frame rate we'll adopt from a source file.
 *
 * Every legitimate delivery rate sits at or below this: 23.976, 24, 25,
 * 29.97, 30, 50, 59.94, 60, 100, 120. Above it we're almost certainly
 * looking at raw high-speed capture, where honouring the rate would
 * multiply render time, temp-disk usage and output size several times
 * over for footage that will be played back at a normal rate anyway.
 */
const MAX_FPS = 120;

/**
 * Read the source video's real frame rate so the export can preserve it.
 *
 * Renders used to be hard-coded to 30fps, which silently resampled the
 * user's footage: 24fps and 25fps material picked up judder, and 60fps
 * material lost half its frames. For a tool whose only job is burning
 * captions onto someone else's video, quietly changing its frame rate is
 * a defect.
 *
 * Probing is best-effort by design. Every failure path returns
 * DEFAULT_FPS, which is exactly the old behaviour — a weird container
 * should cost you the improvement, never the export.
 */
async function detectSourceFps(
  sourceFile: string,
  isAudioOnly: boolean
): Promise<number> {
  // Audio-only renders draw captions over a flat background. There are no
  // source frames to preserve, and 30 keeps the animations smooth.
  if (isAudioOnly) return DEFAULT_FPS;

  try {
    const meta = await getVideoMetadata(sourceFile);
    const raw = meta.fps;

    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
      console.warn(
        `[/api/render] source reported an unusable fps (${String(raw)}) — falling back to ${DEFAULT_FPS}`
      );
      return DEFAULT_FPS;
    }
    // Below 1fps is either a timelapse stored oddly or a bad probe.
    // Rendering captions at 0.5fps would make every animation a slideshow.
    if (raw < 1) {
      console.warn(
        `[/api/render] source fps ${raw} is below 1 — falling back to ${DEFAULT_FPS}`
      );
      return DEFAULT_FPS;
    }
    if (raw > MAX_FPS) {
      console.warn(
        `[/api/render] source fps ${raw} exceeds the ${MAX_FPS} cap — rendering at ${MAX_FPS}. ` +
          `High-speed capture is rendered at the cap so export time and disk use stay bounded.`
      );
      return MAX_FPS;
    }
    return raw;
  } catch (err) {
    console.warn(
      `[/api/render] fps probe failed (${err instanceof Error ? err.message : String(err)}) — falling back to ${DEFAULT_FPS}`
    );
    return DEFAULT_FPS;
  }
}

/**
 * Working directory for cached source media. WEB mode lands downloads
 * here from Supabase Storage; DESKTOP mode reads files written by the
 * IPC helper at the same path. Both modes converge on a single
 * "where to find/put the source bytes" so this route doesn't need to
 * branch beyond reading the right folder.
 */
const WEB_SESSION_DIR = join(tmpdir(), "captora-sessions");
function sessionDir(): string {
  return isDesktopMode() && getLocalSessionsDir()
    ? getLocalSessionsDir()
    : WEB_SESSION_DIR;
}
const REMOTION_ROOT = resolve(process.cwd(), "..", "remotion");
const REMOTION_ENTRY = join(REMOTION_ROOT, "src", "index.ts");

// ── Concurrency guards ───────────────────────────────────────────────────
// Two concurrent renders of the SAME project+style both used to `copyFile`
// into the same deterministic desktop-mode output path with no lock,
// racing at the OS write-position level and risking a truncated/corrupt
// saved file. `inFlightRenders` rejects an exact duplicate outright.
// `activeRenderCount` separately caps TOTAL concurrent renders (different
// projects too) — each one spins up its own Chromium instance via the
// shared bundle, and nothing else in this process limited how many could
// run at once, risking OOM for the whole Next.js server on a burst of
// export requests.
const inFlightRenders = new Set<string>();
let activeRenderCount = 0;
const MAX_CONCURRENT_RENDERS = 3;

// The bundle lands in the OS temp dir, which Windows Storage Sense / Disk
// Cleanup / AV tools can wipe while the server is still running. Caching
// the path forever then fails every export with "index.html does not
// exist" until an app restart — so re-verify the folder before each use
// and rebundle if it's gone. A failed bundle is also dropped from the
// cache so the next export retries instead of replaying the rejection.
let bundlePromise: Promise<string> | null = null;
function startBundle(): Promise<string> {
  console.log(`[/api/render] bundling Remotion entry: ${REMOTION_ENTRY}`);
  // Disable webpack's filesystem cache entirely. By default Remotion's
  // bundler writes it to `node_modules/.cache` relative to the bundle
  // context, which — in a packaged build — sits inside the app's install
  // directory. When Captora is installed under C:\Program Files (a
  // per-machine / "run as admin" install) that tree is read-only for the
  // logged-in user, so the cache mkdir throws "EPERM: operation not
  // permitted, mkdir '...\node_modules'" and every export fails.
  //
  // A previous attempt only redirected `cacheDirectory` to tmpdir, but
  // Remotion's default config also sets an explicit `cacheLocation`, which
  // webpack prefers — so the cache still landed in the install dir and the
  // EPERM persisted. Turning the cache off is the bulletproof fix: webpack
  // then writes nothing outside the temp outDir. The only cost is that the
  // first export after each app launch can't reuse a prior run's cache,
  // and since getBundle() memoises the bundle for the whole session that
  // happens at most once per launch.
  const p = bundle({
    entryPoint: REMOTION_ENTRY,
    webpackOverride: (config) => ({ ...config, cache: false }),
  }).then((url) => {
    console.log(`[/api/render] bundle ready: ${url}`);
    return url;
  });
  p.catch(() => {
    if (bundlePromise === p) bundlePromise = null;
  });
  bundlePromise = p;
  return p;
}
async function getBundle(): Promise<string> {
  const cached = bundlePromise ?? startBundle();
  const url = await cached;
  if (existsSync(join(url, "index.html"))) return url;
  // Concurrent exports may all notice the missing folder; only the first
  // swaps in a new bundle, the rest await that same promise.
  if (bundlePromise === cached) {
    console.warn(`[/api/render] cached bundle missing (${url}) — rebundling`);
    startBundle();
  }
  return bundlePromise ?? startBundle();
}

interface RenderBody {
  projectId?: string;
  ext?: string;
  style?: CaptionStyleId;
  words?: Array<{ word: string; start: number; end: number }>;
  durationSec?: number;
  computedStyle?: Record<string, unknown>;
  /**
   * When true: render with a transparent background and VP9 codec, output
   * `.webm` with a real alpha channel. The user can then drop the file
   * straight onto their own footage in any editor — no more screen-blend
   * tricks to remove black.
   */
  transparent?: boolean;
  /**
   * User-uploaded fonts (with signed URLs). Forwarded to the composition
   * via inputProps so the FontLoader inside the bundle can register the
   * @font-face before frames render — otherwise the renderer falls back
   * to the system default and the chosen family is silently lost.
   */
  customFonts?: Array<{ family: string; url: string; format: "ttf" | "otf" | "woff" | "woff2" }>;
  /**
   * Output canvas dimensions, derived from the dropped media's aspect.
   * Forwarded as inputProps — Root.tsx's calculateMetadata picks them
   * up so selectComposition returns the right size, and the rendered
   * MP4 / MOV comes out at that aspect (9:16, 16:9, 1:1, 4:5, …).
   */
  width?: number;
  height?: number;
  /**
   * Per-line entrance-animation overrides keyed by centisecond start
   * time. Forwarded into the composition so the rendered MP4 matches
   * the user's per-line picks from the editor.
   */
  lineAnimations?: Record<string, string>;
  /**
   * Per-line FULL template overrides keyed by centisecond start time.
   * Each value is a fully-merged CaptionStyle object (preset + the
   * project's global Text-panel overrides). The composition uses
   * these in place of the project-wide `computedStyle` for matching
   * lines, letting one project mix templates per line.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lineStyles?: Record<string, any>;
  /**
   * Per-word fontSize multipliers keyed by centisecond start time —
   * same key convention as `lineAnimations` / `lineStyles`. 1.0 = the
   * line's own fontSize, 1.5 = 150%. Forwarded into the composition so
   * a word the user enlarged in the editor is enlarged in the MP4 too;
   * without it the preview and the export disagree.
   */
  wordSizes?: Record<string, number>;
  /**
   * User-forced line breaks: indexes in `words[]` after which the
   * captions grouper must start a new line. Arrived as `number[]`
   * (Set is not JSON-serialisable). Forwarded straight into the
   * composition inputProps — CaptionsTimeline rebuilds the Set on
   * the receiving side.
   */
  userBreaks?: number[];
  /**
   * Caption grouping mode — "phrase" (default 3-6 word chunks) or
   * "sentence" (whole sentence per line). Forwarded into the
   * composition inputProps so the rendered MP4's line grouping
   * matches the editor's Captions panel toggle.
   */
  captionMode?: "phrase" | "sentence";
}

/**
 * Locate the source media on the local filesystem. Tries the
 * tmpdir-cache first (fresh transcribes leave a copy there) and falls
 * back to downloading from Supabase Storage for projects opened from
 * Recent Videos.
 */
async function ensureLocalSource(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  projectId: string,
  ext: string,
  storagePath: string | null
): Promise<string> {
  const cached = join(sessionDir(), `${projectId}${ext}`);
  if (existsSync(cached)) {
    // Same reasoning as /api/transcribe's touch: desktop mode's hourly
    // tempCleanup sweep (electron/src/tempCleanup.ts) has no concept of
    // "a route is currently reading this file" and deletes anything
    // untouched for 12h. Touching mtime here closes the gap where a
    // source sitting near that boundary gets unlinked mid-render — the
    // sweep only runs hourly and this route's own maxDuration (10 min)
    // is well under that, so a fresh touch keeps the file safely under
    // the threshold for as long as this request could still need it.
    await utimes(cached, new Date(), new Date()).catch(() => {});
    return cached;
  }

  // In desktop mode the file MUST exist locally (was written via IPC
  // when the user dropped it into the editor). If it's missing here,
  // either auto-cleanup (12h sweep) deleted it, or the project was
  // synced from another machine. Tell the user to re-upload rather
  // than silently failing on a Supabase round-trip that won't help.
  if (isDesktopMode()) {
    throw new Error(
      `Source media missing locally for project ${projectId}. The 12-hour cleanup may have removed it — re-upload the original file to render again.`
    );
  }

  if (!storagePath) {
    throw new Error(
      `Source media missing for project ${projectId}. Re-upload and transcribe.`
    );
  }

  // Web mode: download from Supabase Storage. Path convention:
  // <userId>/<projectId>.<ext>.
  void userId; // referenced in path RLS but not needed here.
  await mkdir(sessionDir(), { recursive: true });
  await downloadToFile(supabase, SOURCE_BUCKET, storagePath, cached);
  return cached;
}

export async function POST(req: NextRequest) {
  let publicAssetPath: string | null = null;
  let outPath: string | null = null;
  let lockKey: string | null = null;

  try {
    // ───── Auth gate ─────
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ ok: false, error: "Not signed in" }, { status: 401 });
    }

    // ───── Parse + validate body ─────
    const body = (await req.json()) as RenderBody;
    const { projectId, style, words, durationSec, computedStyle, transparent, customFonts, width, height, lineAnimations, lineStyles, wordSizes, userBreaks, captionMode } = body;
    if (!projectId || !body.ext || !style || !Array.isArray(words)) {
      return NextResponse.json(
        { ok: false, error: "Missing required fields: projectId, ext, style, words" },
        { status: 400 }
      );
    }
    // Both values are concatenated into filesystem paths below — the
    // cached source path, and the staged copy inside the Remotion
    // bundle's public folder. Validate before either is used. See
    // lib/pathSafety.ts for why this is an allow-list.
    if (!isValidProjectId(projectId)) {
      return NextResponse.json(
        { ok: false, error: "projectId must be a UUID" },
        { status: 400 }
      );
    }
    const ext = safeMediaExt(body.ext);
    if (!ext) {
      return NextResponse.json(
        { ok: false, error: `Unsupported source extension: ${String(body.ext)}` },
        { status: 400 }
      );
    }
    const compositionId = COMPOSITION_BY_STYLE[style];
    if (!compositionId) {
      return NextResponse.json({ ok: false, error: `Unknown style: ${style}` }, { status: 400 });
    }

    // ───── Concurrency guards ─────
    const renderKey = `${projectId}:${style}`;
    if (inFlightRenders.has(renderKey)) {
      return NextResponse.json(
        { ok: false, error: "A render for this project + style is already in progress. Wait for it to finish before exporting again." },
        { status: 409 }
      );
    }
    if (activeRenderCount >= MAX_CONCURRENT_RENDERS) {
      return NextResponse.json(
        { ok: false, error: "Too many renders in progress right now — try again in a moment." },
        { status: 503 }
      );
    }
    inFlightRenders.add(renderKey);
    activeRenderCount++;
    lockKey = renderKey;

    // ───── Look up project + locate source media ─────
    const { data: project, error: lookupErr } = await supabase
      .from("projects")
      .select("source_path")
      .eq("id", projectId)
      .maybeSingle();
    if (lookupErr || !project) {
      return NextResponse.json(
        { ok: false, error: `Project ${projectId} not found` },
        { status: 404 }
      );
    }

    // Cast — TS struggles to flow our Database generic through the SSR
    // client wrapper. Schema is correct at runtime; cast keeps the build
    // green without weakening DB-layer guarantees.
    const sourcePath = (project as { source_path: string | null }).source_path;

    const sourceFile = await ensureLocalSource(
      supabase,
      user.id,
      projectId,
      ext,
      sourcePath
    );

    console.log(
      `[/api/render] user=${user.id} project=${projectId} style=${style} comp=${compositionId} words=${words.length} durationSec=${durationSec ?? "auto"}`
    );

    // Mark in-flight so other clients see the in-progress state.
    // Cast — see note above about Database-generic flow.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb: any = supabase;
    await sb.from("projects").update({ render_status: "rendering" }).eq("id", projectId);

    // ───── Bundle (cached across requests) ─────
    const tBundle = Date.now();
    const serveUrl = await getBundle();
    console.log(`[/api/render] bundle ready in ${Date.now() - tBundle}ms`);

    // ───── Stage source into bundle's public/ folder ─────
    const bundlePublic = join(serveUrl, "public");
    await mkdir(bundlePublic, { recursive: true });
    const publicName = `render-${projectId}-${randomUUID()}${ext}`;
    publicAssetPath = join(bundlePublic, publicName);
    await copyFile(sourceFile, publicAssetPath);

    const isAudioOnly = AUDIO_EXTS.has(ext.toLowerCase());

    // Probe the source's own frame rate. Detected server-side from the
    // file we're about to render rather than taken from the request body:
    // the browser can't read fps reliably, and this is the one place
    // holding the actual bytes.
    const fps = await detectSourceFps(sourceFile, isAudioOnly);
    console.log(
      `[/api/render] fps: ${fps}${fps === DEFAULT_FPS ? " (default)" : " (from source)"}`
    );

    const inputProps = {
      words,
      fps,
      videoSrc: isAudioOnly ? undefined : publicName,
      audioSrc: isAudioOnly ? publicName : undefined,
      durationSec,
      style: computedStyle,
      transparentBackground: !!transparent,
      customFonts: Array.isArray(customFonts) ? customFonts : undefined,
      // calculateMetadata in remotion/src/Root.tsx reads these and
      // overrides the registered <Composition> default (1080×1920) so
      // the rendered file matches the dropped media's aspect ratio.
      width: typeof width === "number" && width > 0 ? width : undefined,
      height: typeof height === "number" && height > 0 ? height : undefined,
      // Per-line entrance overrides — empty object behaves the same as
      // omitted (composition falls back to the cyclic default).
      lineAnimations:
        lineAnimations && typeof lineAnimations === "object" && Object.keys(lineAnimations).length > 0
          ? lineAnimations
          : undefined,
      // Per-line full-template overrides — already merged with global
      // overrides on the writer side, so the composition can use them
      // directly without re-importing the style catalogue. Empty
      // object → no per-line picks, fall back to project-wide style.
      lineStyles:
        lineStyles && typeof lineStyles === "object" && Object.keys(lineStyles).length > 0
          ? lineStyles
          : undefined,
      // Per-word size multipliers. Same empty-object-is-omitted rule as
      // the two maps above, so a project with no per-word tweaks sends
      // nothing and the composition uses each line's own fontSize.
      wordSizes:
        wordSizes && typeof wordSizes === "object" && Object.keys(wordSizes).length > 0
          ? wordSizes
          : undefined,
      // User-forced line breaks (Item 4). Arrives as a number[]; the
      // composition rebuilds the Set inside CaptionsTimeline before
      // passing to groupWordsIntoLines so the rendered MP4 splits at
      // exactly the same word indexes the captions list displayed.
      userBreaks:
        Array.isArray(userBreaks) && userBreaks.length > 0 ? userBreaks : undefined,
      captionMode: captionMode === "sentence" ? "sentence" : undefined,
    };
    console.log(
      `[/api/render] canvas: ${inputProps.width ?? "default"}×${inputProps.height ?? "default"}`
    );
    console.log(
      `[/api/render] media kind: ${isAudioOnly ? "audio (black bg)" : "video"} ${transparent ? "(TRANSPARENT)" : ""}`
    );

    // ───── Render ─────
    // Let Remotion auto-pick a port for its internal serve-static. We
    // used to pin one via pickRenderPort(), but on Windows the TCP
    // TIME_WAIT state holds the port for up to 60s after
    // selectComposition closes its server — then renderMedia tried to
    // rebind the same port mid-render and failed with:
    //   "You specified port X to be used for the HTTP server, but it
    //    is not available."
    // Remotion's own auto-picker scans free ports per-call so the two
    // internal servers never collide.
    const tComp = Date.now();
    const composition = await selectComposition({
      serveUrl,
      id: compositionId,
      inputProps,
    });
    console.log(
      `[/api/render] composition selected in ${Date.now() - tComp}ms — ${composition.durationInFrames} frames @ ${composition.fps}fps`
    );

    // Transparent renders use **ProRes 4444 in a .mov container** —
    // the industry-standard alpha format. Premiere / After Effects /
    // DaVinci / FCP all import natively.
    //
    // Three things must line up for the alpha to actually survive:
    //   1. codec  = "prores" + proResProfile = "4444"  (alpha-capable encoder)
    //   2. pixelFormat = "yuva444p10le"                  (alpha-bearing pixel layout)
    //   3. imageFormat = "png"                           (Chromium frame capture
    //      must keep alpha; the default `jpeg` strips it and you get black bg)
    const codec = transparent ? "prores" : "h264";
    const outExt = transparent ? "mov" : "mp4";
    const contentType = transparent ? "video/quicktime" : "video/mp4";

    outPath = join(tmpdir(), `captora-render-${randomUUID()}.${outExt}`);

    // ───── Pre-flight disk-space check ─────
    // ProRes 4444 (Transparent mode) output is large — on the order of
    // a few GB per minute at 1080p. If the user's boot volume is close
    // to full, FFmpeg crashes mid-mux
    // with "No space left on device", which in turn kills the Next.js
    // child before it can send the JSON error — the browser sees the
    // generic "Failed to fetch" and the user has no idea what happened.
    //
    // Check BEFORE renderMedia() burns 20 minutes. Surface a clear
    // actionable message so users know to free space or drop the
    // Transparent toggle.
    try {
      const fsp = await import("fs/promises");
      // Node 18.15+ ships fs.statfs; older Nodes lack it. Guard.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const anyFsp: any = fsp as any;
      if (typeof anyFsp.statfs === "function") {
        const stats = await anyFsp.statfs(tmpdir());
        const availableBytes = Number(stats.bavail) * Number(stats.bsize);
        // Rough per-second footprint AT 30 FPS, 1080p:
        //   Transparent (ProRes 4444, captions only): ~18 MB/s
        //   Regular  (H.264, full video):             ~15 MB/s
        // Plus a 2 GB safety cushion for Chromium boot + logs.
        //
        // Remotion pipes captured frames straight into FFmpeg's stdin —
        // it never parks a folder of PNGs on disk — so the temp cost is
        // essentially the output file itself. Crucially, Transparent mode
        // hides the source video and renders CAPTIONS ONLY over an alpha
        // background, so the ProRes 4444 frames are almost entirely empty
        // and compress far below the ~41 MB/s full-motion ProRes figure.
        // The earlier 45 MB/s estimate was for full-motion ProRes and, on
        // a long or high-resolution clip, produced absurd numbers (e.g.
        // ~106 GB for an 11-min render) that blocked exports which would
        // in reality have fit easily.
        //
        // Scaled by frame rate and pixel count (ProRes bitrate is
        // per-frame and roughly proportional to resolution), so a 60fps
        // or 4K export still gets a proportionally larger estimate —
        // under-estimating is the direction that lets a render die on
        // "No space left on device" twenty minutes in.
        const perSecMBAt30 = transparent ? 18 : 15;
        const pixelScale = Math.max(
          1,
          (composition.width * composition.height) / (1920 * 1080)
        );
        const perSecMB = perSecMBAt30 * (fps / 30) * pixelScale;
        const durationSecEstimate = Number(durationSec) || 60;
        const neededBytes =
          durationSecEstimate * perSecMB * 1024 * 1024 + 2 * 1024 * 1024 * 1024;
        if (availableBytes < neededBytes) {
          const availableGB = (availableBytes / 1e9).toFixed(1);
          const neededGB = (neededBytes / 1e9).toFixed(1);
          throw new Error(
            `Not enough disk space to render. ` +
              `${availableGB} GB free but this render needs ~${neededGB} GB temp space` +
              (transparent
                ? ` (Transparent mode uses ProRes 4444, which is ~3x larger than regular MP4). ` +
                  `Free up space, OR uncheck Transparent and export as MP4 instead.`
                : `. Free up disk space and try again.`)
          );
        }
      }
    } catch (err) {
      // If the pre-check itself threw our own message, re-throw so the
      // caller sees it. Otherwise (missing statfs, permission error)
      // silently continue — the render might still succeed, and it's
      // better to try than to block on a false negative.
      if (err instanceof Error && err.message.startsWith("Not enough disk")) {
        throw err;
      }
    }

    const tRender = Date.now();
    // Periodic progress logging — the only prior signal of "still working
    // vs hung" was the open HTTP connection itself. This doesn't give the
    // client a progress bar, but it makes a stalled render visible in
    // server logs instead of looking identical to a dead request until
    // either renderMedia() resolves or the platform's own timeout fires.
    let lastLoggedPct = -1;
    await renderMedia({
      composition,
      serveUrl,
      codec,
      proResProfile: transparent ? "4444" : undefined,
      pixelFormat: transparent ? "yuva444p10le" : undefined,
      // PNG keeps alpha; JPEG (the project default in remotion.config.ts)
      // would silently flatten transparency to black.
      imageFormat: transparent ? "png" : "jpeg",
      outputLocation: outPath,
      inputProps,
      onProgress: ({ progress }) => {
        const pct = Math.floor(progress * 100);
        if (pct >= lastLoggedPct + 20 || pct === 100) {
          console.log(`[/api/render] progress: ${pct}% (project=${projectId})`);
          lastLoggedPct = pct;
        }
      },
    });
    console.log(
      `[/api/render] rendered in ${Date.now() - tRender}ms (codec=${codec}${transparent ? " 4444 alpha" : ""})`
    );

    // ───── File size + streaming ─────
    // Long 4K renders blow past Node's 2 GiB single-Buffer limit, so we
    // never call readFile() on the rendered MP4. Instead we stat() for
    // Content-Length and stream the file straight from disk for the
    // response body. WEB-mode Supabase upload still needs the bytes —
    // but it streams server-side too (uploadRender accepts a Buffer
    // OR a stream-friendly upload path; for desktop mode we skip it
    // entirely, which is the path multi-GB renders take in practice).
    const renderedStat = await stat(outPath);
    const renderedSize = renderedStat.size;
    if (renderedSize === 0) {
      // renderMedia() resolved without throwing but produced nothing —
      // an ffmpeg/Chromium edge case downstream from what we can detect
      // earlier. Without this check the route reported "rendered"
      // (DB status + streamed response) for a broken, empty file with
      // no way for the user to tell short of playing it back.
      throw new Error("Render produced an empty output file — the encoder likely failed silently. Try exporting again.");
    }

    // ───── Persist the render ─────
    // WEB mode: upload to Supabase Storage so the user can re-download
    //           later from any device.
    // DESKTOP mode: write to the local renders folder under the
    //           Electron user-data dir. Cloud upload is skipped — the
    //           file lives on the user's PC and is also streamed back
    //           to the browser as a download below. Desktop projects
    //           store the local path in `render_url` so the home
    //           screen's "Recent" thumbnails can resolve it.
    let renderRefPath: string | null = null;
    if (isDesktopMode() && getLocalRendersDir()) {
      try {
        const localRendersDir = getLocalRendersDir();
        await mkdir(localRendersDir, { recursive: true });
        const safeProject = projectId.slice(0, 8);
        const targetName = `captora-${style}-${safeProject}.${outExt}`;
        const targetPath = join(localRendersDir, targetName);
        await copyFile(outPath, targetPath);
        renderRefPath = targetPath;
        console.log(`[/api/render] desktop-mode → saved to ${targetPath}`);
      } catch (err) {
        console.warn("[/api/render] local render copy failed:", err);
      }
    } else {
      // WEB mode only — guard against the 2 GiB readFile limit by
      // skipping the cloud upload entirely for renders that won't fit
      // in a single Buffer. The user still gets the streamed download
      // below; only the long-term cloud copy is sacrificed.
      const TWO_GIB = 2 * 1024 * 1024 * 1024;
      if (renderedSize < TWO_GIB) {
        const rendered = await readFile(outPath);
        // Pass the real container so a transparent ProRes render is
        // stored as .mov with video/quicktime instead of being
        // mislabelled .mp4.
        const upload = await uploadRender(
          supabase,
          user.id,
          projectId,
          rendered,
          `.${outExt}`
        ).catch((err) => {
          console.warn("[/api/render] upload to storage failed:", err);
          return null;
        });
        renderRefPath = upload?.path ?? null;
      } else {
        console.warn(
          `[/api/render] render is ${(renderedSize / 1e9).toFixed(2)}GB ` +
          `— skipping Supabase upload (>2 GiB exceeds Node readFile limit). ` +
          `User still gets the streamed download.`
        );
      }
    }

    await sb
      .from("projects")
      .update({
        render_status: "rendered",
        render_url: renderRefPath,
        rendered_at: new Date().toISOString(),
      })
      .eq("id", projectId);

    // ───── Stream rendered file back to caller ─────
    // Web Response can take a Web ReadableStream. We adapt the Node
    // fs.createReadStream via Readable.toWeb so we never materialise
    // the whole MP4 in memory — the kernel pipes the file through to
    // the client one chunk at a time. Browsers handle multi-GB blob
    // downloads fine; the bottleneck was always server-side readFile.
    const filename = `captora-${style}-${projectId.slice(0, 8)}.${outExt}`;
    const nodeStream = createReadStream(outPath);
    // Hook cleanup to the stream's lifecycle: the finally block at the
    // end of this handler runs as soon as we return, well before the
    // browser finishes downloading the bytes — unlinking outPath there
    // would race the stream and (on Windows) leak the 4GB temp file.
    // We attach 'close' here, then null out the closure-scoped outPath
    // so the finally block skips it.
    const tempToCleanup = outPath;
    outPath = null;
    nodeStream.once("close", () => {
      void unlink(tempToCleanup).catch(() => { /* best-effort */ });
    });
    const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
    return new NextResponse(webStream, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(renderedSize),
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[/api/render] failed:", message);
    if (err instanceof Error && err.stack) console.error(err.stack);
    // Best-effort: mark the project failed so the editor can surface it.
    try {
      const body = (await req.clone().json().catch(() => ({}))) as RenderBody;

      // Report the failure so export breakage shows up in the dashboard
      // instead of only in this user's local console. Fire-and-forget —
      // the user's error response must not wait on it. Only structural
      // facts go into context: no words, no style objects, no paths.
      void reportServerEvent({
        event: "render.failed",
        message,
        stack: err instanceof Error ? err.stack : undefined,
        context: {
          projectId: body.projectId,
          style: body.style,
          transparent: !!body.transparent,
          durationSec: body.durationSec,
          wordCount: Array.isArray(body.words) ? body.words.length : 0,
          width: body.width,
          height: body.height,
          desktopMode: isDesktopMode(),
        },
      });

      if (body.projectId) {
        const supabase = await createClient();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const failSb: any = supabase;
        await failSb
          .from("projects")
          .update({ render_status: "failed" })
          .eq("id", body.projectId);
      }
    } catch {
      /* swallow — already handling an error */
    }
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  } finally {
    if (lockKey) {
      inFlightRenders.delete(lockKey);
      activeRenderCount--;
    }
    if (publicAssetPath) await unlink(publicAssetPath).catch(() => {});
    if (outPath) await unlink(outPath).catch(() => {});
  }
}
