import { copyFileSync, existsSync, mkdirSync } from "node:fs";

/** The viewer shows the recorded run when one is committed, and the sample run otherwise. */
const source = existsSync("recordings/run.json") ? "recordings/run.json" : ".foreman/sample/run.json";
if (!existsSync(source)) {
  process.stderr.write("No run to show: commit a recording (npm run record) or run npm run sample first.\n");
  process.exit(1);
}
mkdirSync("viewer/public/data", { recursive: true });
copyFileSync(source, "viewer/public/data/run.json");
process.stdout.write(`viewer data: ${source}\n`);
