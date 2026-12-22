// Compiles the package in the current folder from src/ to dist/: what is published is plain JavaScript with its types.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
execFileSync("tsc", ["-p", "tsconfig.build.json"], { stdio: "inherit" });
if (existsSync("dist/cli.js")) chmodSync("dist/cli.js", 0o755);
