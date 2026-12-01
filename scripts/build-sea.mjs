#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";

const require = createRequire(import.meta.url);
const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const BRIDGE_DIR = path.join(ROOT_DIR, "bridge");
const DIST_SEA_DIR = path.join(ROOT_DIR, "dist-sea");

function parseArgs(argv) {
  let out = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out" && argv[i + 1]) {
      out = argv[i + 1];
      i += 1;
    }
  }
  return { out };
}

function defaultBinaryName() {
  const osName =
    process.platform === "win32"
      ? "win"
      : process.platform === "darwin"
        ? "macos"
        : "linux";
  const ext = process.platform === "win32" ? ".exe" : "";
  return `dc-bridge-${osName}-${process.arch}${ext}`;
}

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

async function main() {
  const { out } = parseArgs(process.argv.slice(2));
  const binaryPath = out
    ? path.resolve(ROOT_DIR, out)
    : path.join(DIST_SEA_DIR, defaultBinaryName());

  fs.mkdirSync(DIST_SEA_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(binaryPath), { recursive: true });

  const bundlePath = path.join(DIST_SEA_DIR, "bridge.cjs");
  const blobPath = path.join(DIST_SEA_DIR, "sea-prep.blob");
  const seaConfigPath = path.join(DIST_SEA_DIR, "sea-config.json");

  const esbuildPkg = path.join(BRIDGE_DIR, "node_modules", "esbuild", "lib", "main.js");
  const postjectCli = path.join(BRIDGE_DIR, "node_modules", "postject", "dist", "cli.js");

  if (!fs.existsSync(esbuildPkg)) {
    throw new Error(`esbuild not found at ${esbuildPkg}. Run npm run install:all first.`);
  }
  if (!fs.existsSync(postjectCli)) {
    throw new Error(`postject not found at ${postjectCli}. Run npm install --prefix bridge first.`);
  }

  console.log("[sea] 1/5 Bundling bridge/src/index.ts with esbuild...");
  const esbuild = require(esbuildPkg);
  await esbuild.build({
    entryPoints: [path.join(BRIDGE_DIR, "src", "index.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    outfile: bundlePath,
  });

  console.log("[sea] 2/5 Generating SEA preparation blob...");
  fs.writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: bundlePath,
        output: blobPath,
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
      },
      null,
      2,
    ),
  );
  run(process.execPath, ["--experimental-sea-config", seaConfigPath]);

  console.log(`[sea] 3/5 Copying Node binary to ${binaryPath}...`);
  fs.copyFileSync(process.execPath, binaryPath);
  if (process.platform !== "win32") {
    fs.chmodSync(binaryPath, 0o755);
  }

  if (process.platform === "darwin") {
    run("codesign", ["--remove-signature", binaryPath]);
  } else if (process.platform === "win32") {
    try {
      run("signtool", ["remove", "/s", binaryPath]);
    } catch {
      // signtool may be absent or binary unsigned; postject will still succeed
    }
  }

  console.log("[sea] 4/5 Injecting SEA blob with postject...");
  const postjectArgs = [
    postjectCli,
    binaryPath,
    "NODE_SEA_BLOB",
    blobPath,
    "--sentinel-fuse",
    "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
    "--overwrite",
  ];
  if (process.platform === "darwin") {
    postjectArgs.push("--macho-segment-name", "NODE_SEA");
  }
  run(process.execPath, postjectArgs);

  if (process.platform === "darwin") {
    run("codesign", ["--sign", "-", binaryPath]);
  }

  console.log("[sea] 5/5 Smoke testing --version...");
  const versionOut = execFileSync(binaryPath, ["--version"], { encoding: "utf8" }).trim();
  if (!versionOut.startsWith("dc-cloudflare-bridge v")) {
    throw new Error(`Unexpected --version output: ${versionOut}`);
  }
  console.log(`[sea] Success: ${binaryPath} (${versionOut})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
