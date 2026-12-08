import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const nodeFileSystem = {
  async readText(filePath) {
    return readFile(filePath, "utf8");
  },
  async writeText(filePath, contents) {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, contents, "utf8");
  },
};

let impl = nodeFileSystem;

export function setFileSystem(next) {
  impl = { ...nodeFileSystem, ...next };
}

export function resetFileSystem() {
  impl = nodeFileSystem;
}

export function readText(filePath) {
  return impl.readText(filePath);
}

export function writeText(filePath, contents) {
  return impl.writeText(filePath, contents);
}
