import fs from "node:fs";
import path from "node:path";

const LINUX_SHARP_MACHINES = new Map([
  ["linux-x64", 62],
  ["linux-arm64", 183],
]);

// Inspect ELF64 little-endian shared objects without loading foreign CPU code.
function linuxSharedObject(file, machine) {
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  const fd = fs.openSync(file, "r");
  try {
    const header = Buffer.alloc(64);
    return (
      fs.readSync(fd, header, 0, header.length, 0) === header.length &&
      header.subarray(0, 7).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])) &&
      header.readUInt16LE(16) === 3 &&
      header.readUInt16LE(18) === machine
    );
  } finally {
    fs.closeSync(fd);
  }
}

function readPackage(dir) {
  const file = path.join(dir, "package.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

function sharpBinary(dir, pkg, target) {
  if (pkg.name === `@img/sharp-libvips-${target}`) {
    const binary = pkg.exports?.["./binary"];
    return /^\.\/lib\/libvips-cpp\.so(?:\.\d+)+$/.test(binary) ? binary : undefined;
  }
  if (pkg.exports?.["./sharp.node"] !== "./index.cjs") return;
  if (!fs.statSync(path.join(dir, "index.cjs"), { throwIfNoEntry: false })?.isFile()) return;
  return `lib/sharp-${target}-${pkg.version}.node`;
}

function matchingBinary(root, target, name, version) {
  const dir = path.join(root, name);
  const pkg = readPackage(dir);
  if (pkg?.name !== name || pkg.version !== version) return;
  if (!/^\d+\.\d+\.\d+$/.test(version)) return;
  const binary = sharpBinary(dir, pkg, target);
  return binary && path.join(dir, binary);
}

export function sharpErrors(root, target) {
  const machine = LINUX_SHARP_MACHINES.get(target);
  if (!machine) return [];
  const expected = readPackage(path.join(root, "sharp"))?.optionalDependencies;
  const errors = [];
  for (const name of [`@img/sharp-${target}`, `@img/sharp-libvips-${target}`]) {
    const file = matchingBinary(root, target, name, expected?.[name]);
    if (!file || !linuxSharedObject(file, machine)) {
      errors.push(`${name}: missing or incompatible shared object for ${target}`);
    }
  }
  return errors;
}
