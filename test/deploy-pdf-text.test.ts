// Deploy patch: ALZA_PDF_MODE=text makes order_document return extracted PDF text.
import { describe, expect, it } from "vitest";
import { pdfText } from "../src/domain/mobile-account.js";
import { formatOrderDocument } from "../src/tools/account-format.js";
import { ORDER_DOCUMENT } from "../src/tools/output-schemas.js";

/** A minimal one-page PDF that draws `text` with Helvetica, with a valid xref table. */
function minimalPdf(text: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) body += `${String(off).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

describe("deploy patch: ALZA_PDF_MODE=text", () => {
  it("extracts the text of a PDF body", async () => {
    const out = await pdfText(minimalPdf("Faktura 2026-0042").toString("base64"));
    expect(out).toBeDefined();
    expect(out!.pdfPages).toBe(1);
    expect(out!.pdfText).toContain("Faktura 2026-0042");
    expect(out!.pdfTextTruncated).toBe(false);
  });

  it("leaves non-PDF binaries alone", async () => {
    expect(await pdfText(Buffer.from("GIF89a....").toString("base64"))).toBeUndefined();
  });

  it("the result validates against the output schema and the text channel shows it", () => {
    const env = { name: "Faktura", href: "https://pdf.alza.cz/x", contentType: "application/pdf", byteLength: 900, text: null, base64: null, pdfPages: 1, pdfText: "Faktura 2026-0042", pdfTextTruncated: false };
    expect(ORDER_DOCUMENT.safeParse(env).success).toBe(true);
    const text = formatOrderDocument(env);
    expect(text).toContain("## PDF text (1 page)");
    expect(text).toContain("Faktura 2026-0042");
    expect(text).not.toContain("structuredContent.base64");
  });
});
