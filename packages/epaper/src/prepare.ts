import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  exec as defaultExec,
  type Exec,
  main,
  parseArgs,
  runOrThrow,
  UsageError,
} from "@frame/cli";
import { EPD_TONES, epdDither } from "./epd.ts";
import { type Dither, loadProfile, type Profile } from "./profile.ts";

export interface PrepareOptions {
  profile: Profile;
  output?: string;
  outDir?: string;
  fit?: boolean;
  rotate?: boolean;
  dither?: Dither;
  tone?: string;
}

const DITHER_METHODS: readonly string[] = ["FloydSteinberg", "Riemersma", "None"];

function sourceArgs(input: string, opts: PrepareOptions, preFilter: string[]): string[] {
  const { profile } = opts;
  const geometry = `${profile.width}x${profile.height}`;
  const resize = opts.fit
    ? ["-resize", geometry, "-background", "white", "-gravity", "center", "-extent", geometry]
    : ["-resize", `${geometry}^`, "-gravity", "center", "-extent", geometry];
  return [
    input,
    "-auto-orient",
    "-colorspace",
    "sRGB",
    ...(opts.rotate ? ["-rotate", "90"] : []),
    ...preFilter,
    ...resize,
  ];
}

// The epdoptimize backend only needs the photo oriented and sized; tone mapping
// and dithering happen in the library.
export function resizeArgs(input: string, output: string, opts: PrepareOptions): string[] {
  return [...sourceArgs(input, opts, []), "-depth", "8", output];
}

export function magickArgs(input: string, output: string, opts: PrepareOptions): string[] {
  const { profile } = opts;
  return [
    ...sourceArgs(input, opts, profile.preFilter),
    "-dither",
    opts.dither ?? profile.dither,
    "-remap",
    profile.palette,
    "-strip",
    "-depth",
    "8",
    output,
  ];
}

function defaultOutput(input: string, dir: string): string {
  const name = basename(input);
  const dot = name.lastIndexOf(".");
  return join(dir, `${dot === -1 ? name : name.slice(0, dot)}.png`);
}

export type EpdRunner = typeof epdDither;

export async function prepareImage(
  input: string,
  opts: PrepareOptions,
  run: Exec = defaultExec,
  epd: EpdRunner = epdDither,
): Promise<string> {
  const { profile } = opts;
  if (profile.backend !== "magick" && profile.backend !== "epdoptimize") {
    throw new UsageError(
      `profile '${profile.id}' uses backend '${profile.backend}'; ` +
        `only 'magick' and 'epdoptimize' are supported`,
    );
  }
  if (profile.backend === "epdoptimize" && opts.dither === "Riemersma") {
    throw new UsageError("the epdoptimize backend supports --dither FloydSteinberg or None");
  }
  if (!existsSync(profile.palette)) throw new Error(`palette not found: ${profile.palette}`);

  let output = opts.output;
  if (!output) {
    const dir = opts.outDir ?? profile.artwork;
    if (!existsSync(dir)) throw new Error(`output folder not found: ${dir}`);
    output = defaultOutput(input, dir);
  }
  if (profile.backend === "magick") {
    await runOrThrow(["magick", ...magickArgs(input, output, opts)], undefined, run);
    return output;
  }

  const work = mkdtempSync(join(tmpdir(), "epd-"));
  try {
    const resized = join(work, "resized.png");
    await runOrThrow(["magick", ...resizeArgs(input, resized, opts)], undefined, run);
    await epd(
      resized,
      output,
      profile.width,
      profile.height,
      opts.dither === "None" ? "quantizationOnly" : "errorDiffusion",
      opts.tone,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return output;
}

const USAGE = `usage: prepare.ts [options] INPUT [OUTPUT]

  INPUT    any format ImageMagick can read (HEIC, JPEG, PNG, ...)
  OUTPUT   defaults to <artwork>/<INPUT basename>.png

options:
  --profile ID     device profile: which panel to prepare for
                   (default: $EPAPER_PROFILE, or the configured default profile)
  --out-dir DIR    where to write the PNG (default: $EPAPER_IMAGES, or the profile's artwork folder)
  --fit            fit inside the panel and pad with white
                   (default is cover + centre-crop, which fills the panel)
  --rotate         rotate 90 degrees first, for portrait photos/mounting
  --dither METHOD  FloydSteinberg (default), Riemersma or None
  --tone PRESET    epdoptimize tone preset (default: vivid). "art" keeps pale or muted
                   artwork rich; balanced and soft flatten it, vivid over-saturates it
  -h, --help       show this help

Profiles live in profiles.json; run \`bun profile.ts --list\`.
Requires ImageMagick 7 ("magick") built with HEIC support.`;

export interface PrepareDeps {
  exec?: Exec;
  epd?: EpdRunner;
  out?: (line: string) => void;
  env?: Record<string, string | undefined>;
}

export async function prepareMain(argv: string[], deps: PrepareDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const out = deps.out ?? console.log;
  const { values, positionals } = parseArgs(
    {
      usage: USAGE,
      options: {
        profile: { type: "string" },
        "out-dir": { type: "string" },
        fit: { type: "boolean" },
        rotate: { type: "boolean" },
        dither: { type: "string" },
        tone: { type: "string" },
      },
    },
    argv,
  );
  const [input, output] = positionals;
  if (!input) throw new UsageError(USAGE);
  if (positionals.length > 2) throw new UsageError(`unexpected argument '${positionals[2]}'`);
  if (values.dither !== undefined && !DITHER_METHODS.includes(values.dither)) {
    throw new UsageError(`unknown dither '${values.dither}' (known: ${DITHER_METHODS.join(", ")})`);
  }

  if (values.tone !== undefined && !EPD_TONES.includes(values.tone)) {
    throw new UsageError(`unknown tone '${values.tone}' (known: ${EPD_TONES.join(", ")})`);
  }

  const profile = loadProfile(values.profile, { env });
  const dither = (values.dither as Dither | undefined) ?? profile.dither;
  const written = await prepareImage(
    input,
    {
      profile,
      output,
      outDir: values["out-dir"] ?? (env.EPAPER_IMAGES || undefined),
      fit: values.fit,
      rotate: values.rotate,
      dither,
      tone: values.tone,
    },
    deps.exec,
    deps.epd,
  );
  out(
    `wrote ${written} (${profile.width}x${profile.height}, ${profile.colours}-colour dithered, ` +
      `profile=${profile.id}, backend=${profile.backend}, dither=${dither})`,
  );
  return 0;
}

if (import.meta.main) {
  main(async (argv) => {
    if (!Bun.which("magick")) throw new Error("ImageMagick 7 ('magick') not found");
    return prepareMain(argv);
  });
}
