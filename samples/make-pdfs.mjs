// Regenerates the sample PDFs (synthetic documents with a text layer). Run: node samples/make-pdfs.mjs
// A row is a string, or [[text, x], [text, x], ...] for table cells; {size} makes a heading; null is a blank line.
import { writeFileSync } from "node:fs";
import { makePdf } from "../test/helpers/pdf.js";

function render(rows) {
  const items = [];
  let y = 740;
  for (const r of rows) {
    if (r === null) { y -= 14; continue; }
    const size = r.size ?? 11;
    const cells = typeof r === "string" ? [[r, 54]] : (r.cells ?? r);
    for (const [text, x] of cells) items.push({ text, x, y, size });
    y -= size + 6;
  }
  return items;
}
const h = (text, size = 16) => Object.assign([[text, 54]], { size });
const save = (name, rows) => writeFileSync(new URL(name, import.meta.url), makePdf([render(rows)]));

save("invoice.pdf", [
  h("Acme Industrial Supply LLC"), "1200 Foundry Road, Pittsburgh, PA 15201", "billing@acme-industrial.example    Tax ID 12-3456789", null,
  h("INVOICE", 20), "Invoice Number: INV-1042", "Invoice Date: January 5, 2026", "Due Date: 02/04/2026", "PO Number: PO-8841", null,
  "Bill To: Northwind Traders", "55 Harbor Way, Seattle, WA 98101", null,
  [["Description", 54], ["Qty", 300], ["Unit Price", 360], ["Amount", 460]],
  [["Hydraulic pump HP-200", 54], ["2", 300], ["450.00", 360], ["900.00", 460]],
  [["Seal kit SK-9", 54], ["5", 300], ["60.00", 360], ["300.00", 460]], null,
  [["Subtotal", 360], ["1,200.00", 460]], [["Tax (8%)", 360], ["96.00", 460]], [["Total Due (USD)", 360], ["$1,296.00", 460]], null,
  "Payment terms: Net 30. Please remit to First Meridian Bank, account 000123456.",
]);

save("receipt.pdf", [
  h("Blue Door Bistro", 18), "412 Elm Street, Portland, OR 97205", "Store #7", null,
  "Date: 10/28/2026   Time: 19:42", "Server: Dana", null,
  [["Burger", 54], ["14.50", 300]], [["Garden salad", 54], ["11.00", 300]], [["Iced tea", 54], ["3.50", 300]], null,
  [["Subtotal", 54], ["29.00", 300]], [["Tax", 54], ["2.32", 300]], [["Tip", 54], ["5.80", 300]], [["TOTAL", 54], ["$37.12", 300]], null,
  "VISA ending 4242    Auth 884201", "Thank you for dining with us!",
]);

save("statement.pdf", [
  h("First Meridian Bank", 18), "Checking Account Statement", "Account ending in 7788", null,
  "Statement Period: October 1, 2026 to October 31, 2026", null,
  [["Beginning Balance", 54], ["$2,450.00", 400]], null,
  [["Date", 54], ["Description", 130], ["Amount", 400]],
  [["10/03/2026", 54], ["Payroll deposit", 130], ["1,500.00", 400]],
  [["10/09/2026", 54], ["Grocery Mart", 130], ["-300.00", 400]],
  [["10/15/2026", 54], ["Pacific Power utility", 130], ["-544.50", 400]], null,
  [["Ending Balance", 54], ["$3,105.50", 400]],
]);

save("letter.pdf", [
  h("City of Riverton - Office of the Clerk", 14), "April 3, 2026", null,
  "Dear Resident,", null,
  "This letter is to inform you that the public hearing on the proposed zoning change for", "Maple Avenue will take place on May 12, 2026 at City Hall, 200 Main Street.",
  "Comments may be submitted to the clerk, Maria Alvarez, before the hearing.", null, "Sincerely,", "Maria Alvarez, City Clerk",
]);
