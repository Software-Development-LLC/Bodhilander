import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** An app root whose Crew shim gh sits first on PATH, ahead of a real gh in `bin`; BODHI_GH is unset until cleanup. */
export function ghBehindShim(): {
  appRoot: string;
  bin: string;
  gh: string;
  pathEnv: string;
  cleanup: () => void;
} {
  const configured = process.env.BODHI_GH;
  delete process.env.BODHI_GH;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gh-behind-shim-"));
  const shim = path.join(appRoot, "resources", "crew", "gh-shim");
  const bin = path.join(appRoot, "bin");
  for (const dir of [shim, bin]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "gh"), "#!/bin/sh\n", { mode: 0o755 });
  }
  return {
    appRoot,
    bin,
    gh: path.join(bin, "gh"),
    pathEnv: `${shim}${path.delimiter}${bin}`,
    cleanup: () => {
      fs.rmSync(appRoot, { recursive: true, force: true });
      if (configured !== undefined) process.env.BODHI_GH = configured;
    },
  };
}
