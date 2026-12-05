import { resolve } from "node:path";

export function binaryPath(root = resolve(import.meta.dir, "..")) {
  return resolve(root, "dist", "tidelock");
}
