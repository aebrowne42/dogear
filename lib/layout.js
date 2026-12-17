// Text positions from a PDF's text layer, normalised to page fractions (0..1, origin top-left), so they can be drawn
// as overlays on a rendered image of the page at any size. Scanned PDFs and images have no text layer and no layout.

/** @returns {Promise<Array<{n:number, items:Array<{s:string,x0:number,y0:number,x1:number,y1:number}>}>>} */
export async function buildLayout(pdf, maxPages = 40) {
  const pages = [];
  for (let n = 1; n <= Math.min(pdf.numPages, maxPages); n++) {
    const page = await pdf.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const items = [];
    for (const it of tc.items) {
      if (typeof it.str !== "string" || !it.str.trim() || !it.transform) continue;
      const [, , c, d, e, f] = it.transform;
      const h = Math.abs(it.height || Math.hypot(c, d) || 0) || 1;
      // PDF space has y up and the baseline at f: pad below for descenders, above for ascenders.
      const [ax, ay] = vp.convertToViewportPoint(e, f - 0.2 * h);
      const [bx, by] = vp.convertToViewportPoint(e + (it.width || 0), f + 0.85 * h);
      items.push({
        s: it.str,
        x0: Math.min(ax, bx) / vp.width, x1: Math.max(ax, bx) / vp.width,
        y0: Math.min(ay, by) / vp.height, y1: Math.max(ay, by) / vp.height,
      });
    }
    pages.push({ n, items });
    page.cleanup();
  }
  return pages;
}
