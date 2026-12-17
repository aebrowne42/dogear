// Web pages and XML made into text for the model (lib/markup.js), and the encodings they arrive in (lib/filetypes.js).
import test from "node:test";
import assert from "node:assert/strict";
import { htmlToText, xmlToText, decodeEntities } from "../lib/markup.js";
import { decodeText, detectMime, ALLOWED_EXTENSIONS } from "../lib/filetypes.js";

const lines = (t) => t.split("\n").filter((l) => l.trim());

test("character references: named, numeric, Windows-1252 range, unknown left alone", () => {
  assert.equal(decodeEntities("Caf&eacute; &amp; &lt;b&gt; &nbsp;x&#8217;s &#x2014; &#150; &copy; &Uuml;"), "Café & <b>  x’s — – © Ü");
  assert.equal(decodeEntities("&madeup; &amp &#0; &#xD800;"), "&madeup; &amp � �");
  assert.equal(decodeEntities("soft&shy;hyphen"), "softhyphen");
});

test("a Word-exported transcript: markup, styles, scripts, comments and hidden parts are dropped; structure is kept", () => {
  const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office"><head>
    <meta http-equiv=Content-Type content="text/html; charset=windows-1252"><title>Q3 Earnings Call</title>
    <style><!-- p.MsoNormal {margin:0in} --></style>
    <!--[if gte mso 9]><xml><w:WordDocument>Print</w:WordDocument></xml><![endif]-->
    <script>var s = "<p>NOT TEXT</p>"; if (a < b) {}</script></head>
    <body><div class=WordSection1>
    <h1>Acme &ndash; Q3 Call</h1>
    <p class=MsoNormal><b>Operator</b>: Good morning, and welcome to Acme&#8217;s call.<o:p></o:p></p>
    <p class=MsoNormal><b>Jane Doe, CEO</b>: Revenue grew 12%.<br>Margins held.</p>
    <p class=MsoListParagraph><![if !supportLists]><span>&middot;<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span><![endif]>Word list item</p>
    <ul><li>Cloud up<li>Devices flat</ul><ol start=3><li>Third</li><li>Fourth</ol>
    <div style="display: none">HIDDEN DIV</div><p hidden>HIDDEN P</p><span style="visibility:hidden">HIDDEN SPAN</span>
    <img src="logo.png" alt="Acme logo"><img src="spacer.gif">
    <pre>  keep
    spacing</pre><noscript>no-script fallback</noscript><template><p>TEMPLATE</p></template>
    </div></body></html>`;
  const r = htmlToText(html);
  assert.equal(r.title, "Q3 Earnings Call");
  assert.equal(r.note, "web page read as text (“Q3 Earnings Call”)");
  assert.deepEqual(lines(r.text), [
    "Q3 Earnings Call",
    "# Acme – Q3 Call",
    "Operator: Good morning, and welcome to Acme’s call.",
    "Jane Doe, CEO: Revenue grew 12%.",
    "Margins held.",
    "· Word list item",
    "- Cloud up",
    "- Devices flat",
    "3. Third",
    "4. Fourth",
    "[image: Acme logo]",
    "  keep",
    "    spacing",
    "no-script fallback",
  ]);
  for (const gone of ["NOT TEXT", "MsoNormal", "WordDocument", "HIDDEN", "TEMPLATE", "<", "spacer"]) assert.ok(!r.text.includes(gone), gone);
});

test("an SEC filing: the hidden XBRL header is dropped, financial table cells are joined into readable rows", () => {
  const html = `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>acme-20260930</title></head><body>
    <div style="display:none"><ix:header><ix:hidden><ix:nonNumeric name="dei:AmendmentFlag">false</ix:nonNumeric></ix:hidden></ix:header></div>
    <p>FORM 10-Q</p>
    <table>
      <tr><td></td><td colspan="3">Three Months Ended September 30,</td></tr>
      <tr><td></td><td colspan="2">2026</td><td></td><td colspan="2">2025</td></tr>
      <tr><td>Revenue</td><td>$</td><td><ix:nonFraction name="us-gaap:Revenues">4,200</ix:nonFraction></td><td></td><td>$</td><td>3,750</td><td></td></tr>
      <tr><td>Net loss</td><td>$</td><td>(120</td><td>)</td><td>$</td><td>(95</td><td>)</td></tr>
      <tr><td>Margin</td><td>31</td><td>%</td><td>29</td><td>%</td></tr>
    </table></body></html>`;
  const r = htmlToText(html);
  assert.deepEqual(lines(r.text), [
    "acme-20260930", "FORM 10-Q", "Three Months Ended September 30,", "2026 | 2025",
    "Revenue | $4,200 | $3,750", "Net loss | $(120) | $(95)", "Margin | 31% | 29%",
  ]);
  assert.ok(!r.text.includes("AmendmentFlag") && !r.text.includes("false"));
});

test("tables: a regular grid keeps its empty cells; page-layout tables and nested tables keep their lines", () => {
  const grid = htmlToText("<table><tr><th>Name</th><th>Phone</th><th>Email</th></tr><tr><td>Ann</td><td></td><td>ann@x.com</td></tr><tr><td>Bob</td><td>555</td><td>bob@x.com</td></tr></table>");
  assert.deepEqual(lines(grid.text), ["Name | Phone | Email", "Ann |  | ann@x.com", "Bob | 555 | bob@x.com"]);

  const layout = htmlToText(`<table width="100%"><tr><td><a href="/">Home</a><br>Investors</td><td>
    <h1>Call Transcript</h1><p><b>Moderator:</b> Welcome.</p><p><b>CFO:</b> Thank you.</p>
    <table border=1><tr><th>Metric</th><th>Q3</th></tr><tr><td><p>Revenue</p></td><td><p>$4.2B</p></td></tr>
    <tr><td>Address</td><td>1 Main St<br>Springfield</td></tr></table><ul><li>Point one</li></ul></td></tr></table>`);
  assert.deepEqual(lines(layout.text), [
    "Home", "Investors", "# Call Transcript", "Moderator: Welcome.", "CFO: Thank you.",
    "Metric | Q3", "Revenue | $4.2B", "Address | 1 Main St Springfield", "- Point one",
  ]);
});

test("broken HTML still gives its text, and stray '<' in text is kept", () => {
  const r = htmlToText('<p>5 < 6 and a&b<table><tr><td>a<td>b<tr><td>c<td>d</table><div>after <span title="x');
  assert.deepEqual(lines(r.text), ["5 < 6 and a&b", "a | b", "c | d", 'after <span title="x']);
  assert.equal(htmlToText("<head><title>T</title><body><p>Body without </head></p>").text, "T\n\nBody without");
  assert.equal(htmlToText("").text, "");
});

test("XML as an outline: attributes, nesting, CDATA, mixed text; no namespace noise; DTD entities never expanded", () => {
  const r = xmlToText(`<?xml version="1.0"?><!DOCTYPE o [ <!ENTITY boom "BOOM"> ]>
    <ns:orders xmlns:ns="urn:x" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="urn:x o.xsd">
      <ns:order id="5521" date="2026-10-01"><ns:customer>Northwind &amp; Co</ns:customer>
        <ns:item sku="A-1"><ns:price currency="USD">19.99</ns:price></ns:item><ns:item sku="B-7"/>
        <ns:note><![CDATA[Leave at <back> door]]></ns:note><ns:empty/><ns:boom>&boom;</ns:boom></ns:order>
    </ns:orders>`);
  assert.equal(r.text, [
    "ns:orders",
    "  ns:order (id=5521, date=2026-10-01)",
    "    ns:customer: Northwind & Co",
    "    ns:item (sku=A-1)",
    "      ns:price (currency=USD): 19.99",
    "    ns:item (sku=B-7)",
    "    ns:note: Leave at <back> door",
    "    ns:boom: &boom;",
  ].join("\n"));
  assert.equal(r.note, "XML read as an outline (root <ns:orders>, 9 elements)");

  const t = xmlToText('<transcript call="Q3"><speaker name="Operator">Good morning.</speaker><speaker name="Jane" role="CEO">Revenue grew <em>12%</em> this <b>quarter</b>.</speaker></transcript>');
  assert.equal(t.text, "transcript (call=Q3)\n  speaker (name=Operator): Good morning.\n  speaker (name=Jane, role=CEO): Revenue grew 12% this quarter .");
});

test("XHTML is read as a web page; XML that can't be parsed is read as it is, with a note", () => {
  const x = xmlToText('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Doc</title></head><body><h1>Hello</h1><p>World &#8212; ok</p></body></html>');
  assert.deepEqual(lines(x.text), ["Doc", "# Hello", "World — ok"]);
  assert.equal(x.note, "XHTML page read as text (“Doc”)");
  const bad = xmlToText("<root><a>1</a><b>2</root>");
  assert.equal(bad.text, "<root><a>1</a><b>2</root>");
  assert.match(bad.note, /^XML read as raw text \(Malformed XML document\)$/);
});

test("web pages and XML in other encodings: UTF-16, Windows-1252, or what the file declares", () => {
  const t = "<p>Café “q” – €5</p>";
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(t, "utf16le")])), t);
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(t, "utf16le").swap16()])), t);
  assert.equal(decodeText(Buffer.from([...Buffer.from("<p>Caf"), 0xe9, 0x20, 0x93, 0x71, 0x94, 0x20, 0x96, 0x20, 0x80, 0x35, ...Buffer.from("</p>")])), t);
  assert.equal(decodeText(Buffer.concat([Buffer.from('<?xml version="1.0" encoding="ISO-8859-15"?><a>'), Buffer.from([0xa4]), Buffer.from("</a>")])), '<?xml version="1.0" encoding="ISO-8859-15"?><a>€</a>');
  assert.equal(decodeText(Buffer.concat([Buffer.from('<meta charset="shift_jis"><p>'), Buffer.from([0x93, 0xfa, 0x96, 0x7b]), Buffer.from("</p>")])), '<meta charset="shift_jis"><p>日本</p>');
  assert.equal(decodeText(Buffer.concat([Buffer.from('<meta charset="no-such-charset"><p>'), Buffer.from([0xe9]), Buffer.from("</p>")])), '<meta charset="no-such-charset"><p>é</p>');

  for (const name of ["a.htm", "a.HTML", "a.xhtml"]) assert.equal(detectMime(Buffer.from("<p>x</p>"), name), "text/html");
  assert.equal(detectMime(Buffer.from([0x3c, 0x70, 0xe9]), "a.htm"), "text/html", "not UTF-8: accepted, decoded as Windows-1252");
  assert.equal(detectMime(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("<p>x</p>", "utf16le")]), "a.htm"), "text/html");
  assert.equal(detectMime(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello", "utf16le")]), "notes.txt"), "text/plain", "UTF-16 text files too");
  assert.throws(() => detectMime(Buffer.from([0x3c, 0x00, 0x70]), "a.htm"), (e) => e.status === 415, "zero bytes without a UTF-16 mark: not text");
  for (const ext of [".htm", ".html", ".xhtml", ".xml"]) assert.ok(ALLOWED_EXTENSIONS.includes(ext), ext);
});
