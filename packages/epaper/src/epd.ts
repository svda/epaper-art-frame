import { writeFileSync } from "node:fs";
import { createCanvas, loadImage } from "canvas";
import {
  aitjcizeSpectra6Palette,
  ditherImage,
  getProcessingPresetNames,
  replaceColors,
} from "epdoptimize";

// "art" is ours, not a library preset: the library's balanced/soft presets squeeze
// the image into the panel's measured luminance range, which flattens pale artwork.
const ART_TONE = {
  toneMapping: {
    mode: "scurve",
    exposure: -0.3,
    saturation: 0.3,
    strength: 0.7,
    shadowBoost: 0,
    highlightCompress: -1.3,
    midpoint: 0.5,
  },
  dynamicRangeCompression: { mode: "off" },
  colorMatching: "rgb",
};

export const EPD_TONES: readonly string[] = [...getProcessingPresetNames(), "art"];

export type EpdDither = "errorDiffusion" | "quantizationOnly";

// The library dithers against the measured (calibrated) palette, then
// replaceColors maps back to the pure device colours the panel is driven with.
export async function epdDither(
  input: string,
  output: string,
  width: number,
  height: number,
  ditheringType: EpdDither = "errorDiffusion",
  tone = "vivid",
): Promise<void> {
  const image = await loadImage(input);
  const source = createCanvas(width, height);
  source.getContext("2d").drawImage(image, 0, 0, width, height);
  const dithered = createCanvas(width, height);
  const device = createCanvas(width, height);
  await ditherImage(
    source as never,
    dithered as never,
    {
      palette: aitjcizeSpectra6Palette,
      ...(tone === "art" ? ART_TONE : { processingPreset: tone }),
      ditheringType,
      errorDiffusionMatrix: "floydSteinberg",
      serpentine: true,
    } as never,
  );
  replaceColors(dithered as never, device as never, aitjcizeSpectra6Palette);
  writeFileSync(output, device.toBuffer("image/png"));
}
