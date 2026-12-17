// Tiny PDF writer for tests/samples: Helvetica text at absolute positions (points, origin bottom-left, Letter size).
export function makePdf(pages, { width = 612, height = 792 } = {}) {
  const esc = (s) => s.replace(/[\\()]/g, "\\$&").replace(/[^\x20-\x7e]/g, "?");
  const objs = [];
  const add = (body) => objs.push(body) && objs.length;
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add(null); // Pages, filled in below
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const kids = [];
  for (const items of pages) {
    const stream = items.map((t) => `BT /F1 ${t.size ?? 11} Tf ${t.x} ${t.y} Td (${esc(t.text)}) Tj ET`).join("\n");
    const contentId = add(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`));
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((b, i) => { offsets.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${b}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** Lay lines out top-down: lines = [[text, x?], ...] or plain strings; returns items for makePdf. */
export function column(lines, { x = 54, top = 740, step = 16, size = 11 } = {}) {
  return lines.map((l, i) => {
    const [text, lx = x, sz = size] = Array.isArray(l) ? l : [l];
    return { text, x: lx, y: top - i * step, size: sz };
  });
}

/** A one-page PDF that is only a JPEG scan (no text layer), stretched to the page: what a scanner produces. */
export function makeImagePdf(jpeg, imgWidth, imgHeight, { width = 612, height = 792 } = {}) {
  const parts = [], offsets = [];
  let len = 0;
  const push = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, "latin1"); parts.push(buf); len += buf.length; };
  const obj = (n, body, stream) => {
    offsets[n] = len; push(`${n} 0 obj\n${body}\n`);
    if (stream) { push("stream\n"); push(stream); push("\nendstream\n"); }
    push("endobj\n");
  };
  push("%PDF-1.4\n");
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, "<< /Type /Pages /Kids [5 0 R] /Count 1 >>");
  obj(3, `<< /Type /XObject /Subtype /Image /Width ${imgWidth} /Height ${imgHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>`, jpeg);
  const content = `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`;
  obj(4, `<< /Length ${content.length} >>`, content);
  obj(5, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents 4 0 R /Resources << /XObject << /Im0 3 0 R >> >> >>`);
  const xref = len;
  push(`xref\n0 6\n0000000000 65535 f \n${[1, 2, 3, 4, 5].map((n) => `${String(offsets[n]).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}
