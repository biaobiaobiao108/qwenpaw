// TS port of check_fillable_fields.py (kept byte-identical across the
// en/zh skill directories, like the Python scripts). Run with:
//   bun scripts/check_fillable_fields.ts <file.pdf>
import { PDFDocument } from "pdf-lib";

const path = process.argv[2];
if (!path) {
  console.error("Usage: bun check_fillable_fields.ts <file.pdf>");
  process.exit(1);
}
const bytes = await Bun.file(path).bytes();
const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
const hasFields = doc.getForm().getFields().length > 0;
if (hasFields) {
  console.log("This PDF has fillable form fields");
} else {
  console.log(
    "This PDF does not have fillable form fields; you will need to visually determine where to enter data",
  );
}
