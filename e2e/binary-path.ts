import { resolve } from "node:path";

export function binaryPath(root = resolve(import.meta.dir, "..")) {
  return resolve(root, "dist", process.platform === "win32" ? "foreman.exe" : "foreman");
}
