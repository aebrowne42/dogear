// Synthetic scans and photos for the OCR tests: text drawn onto a canvas, optionally with an EXIF rotation flag.
import { createCanvas } from "@napi-rs/canvas";

/** Lines of text on a white page. Returns {png, width, height}. */
export function textImage(lines, { width = 1200, height = 900, size = 38, x = 80, top = 90, step = 70 } = {}) {
  const c = createCanvas(width, height), g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, width, height);
  g.fillStyle = "#000"; g.font = `${size}px sans-serif`;
  lines.forEach((l, i) => g.fillText(l, x, top + i * step));
  return { png: c.toBuffer("image/png"), width, height, canvas: c };
}

/**
 * A JPEG the way a phone stores a portrait photo: pixels are sideways and an EXIF Orientation=6 flag says "rotate 90
 * degrees clockwise to display". `upright` is a canvas as it should look when displayed.
 */
export function sidewaysJpegWithExif(upright) {
  const raw = createCanvas(upright.height, upright.width), g = raw.getContext("2d");
  g.translate(0, upright.width); g.rotate(-Math.PI / 2); g.drawImage(upright, 0, 0); // stored rotated counter-clockwise
  const jpg = raw.toBuffer("image/jpeg", 95);
  const tiff = Buffer.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]);
  const body = Buffer.concat([Buffer.from("Exif\0\0"), tiff]);
  const seg = Buffer.concat([Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
  return Buffer.concat([jpg.subarray(0, 2), seg, jpg.subarray(2)]);
}
