#!/usr/bin/env node
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const CACHE_DIR = path.join(PROJECT_ROOT, ".cache", "binaries");
const ARCHIVES_DIR = path.join(
  PROJECT_ROOT,
  "runtime-bundle",
  "_tianji_bundle",
  "archives",
);

export const VERSIONS = {
  tianji: "2.2.0",
  postgres: "16.4.0",
};

const URLS = {
  // GitHub Releases first (fast & reliable in GitHub Actions), Maven Central mirrors as fallback.
  postgresTarGz: [
    `https://github.com/theseus-rs/postgresql-binaries/releases/download/${VERSIONS.postgres}/postgresql-${VERSIONS.postgres}-x86_64-unknown-linux-gnu.tar.gz`,
  ],
  postgresJarFallback: [
    `https://maven-central.storage-download.googleapis.com/maven2/io/zonky/test/postgres/embedded-postgres-binaries-linux-amd64/${VERSIONS.postgres}/embedded-postgres-binaries-linux-amd64-${VERSIONS.postgres}.jar`,
    `https://maven-central-eu.storage-download.googleapis.com/maven2/io/zonky/test/postgres/embedded-postgres-binaries-linux-amd64/${VERSIONS.postgres}/embedded-postgres-binaries-linux-amd64-${VERSIONS.postgres}.jar`,
    `https://repo1.maven.org/maven2/io/zonky/test/postgres/embedded-postgres-binaries-linux-amd64/${VERSIONS.postgres}/embedded-postgres-binaries-linux-amd64-${VERSIONS.postgres}.jar`,
  ],
};

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: opts.quiet ? "pipe" : "inherit",
      ...opts,
    });
    let stderr = "";
    if (opts.quiet && child.stderr) {
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });
    }
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else {
        reject(
          new Error(
            `Command failed (${code}): ${cmd} ${args.join(" ")}${stderr ? `\n${stderr}` : ""}`,
          ),
        );
      }
    });
  });
}

async function downloadFile(urlOrList, dest) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    console.log(`[binaries] cached: ${path.basename(dest)}`);
    return;
  }
  const urls = Array.isArray(urlOrList) ? urlOrList : [urlOrList];
  let lastErr = null;
  for (const url of urls) {
    const tmp = `${dest}.tmp.${process.pid}`;
    try {
      console.log(`[binaries] downloading ${url}`);
      await run("curl", [
        "-fsSL",
        "--retry",
        "3",
        "--retry-delay",
        "2",
        "--connect-timeout",
        "30",
        "-o",
        tmp,
        url,
      ]);
      fs.renameSync(tmp, dest);
      return;
    } catch (err) {
      lastErr = err;
      fs.rmSync(tmp, { force: true });
      console.warn(`[binaries] download failed from ${url}, trying fallback...`);
    }
  }
  throw lastErr || new Error(`Failed to download ${path.basename(dest)}`);
}

export async function preparePostgres() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.mkdirSync(ARCHIVES_DIR, { recursive: true });

  const outArchive = path.join(ARCHIVES_DIR, "postgres-linux-x64.tar.gz");
  const cacheOut = path.join(
    CACHE_DIR,
    `postgres-${VERSIONS.postgres}-linux-x64.tar.gz`,
  );

  if (!process.env.CI && fs.existsSync(cacheOut) && fs.statSync(cacheOut).size > 0) {
    fs.copyFileSync(cacheOut, outArchive);
    console.log("[binaries] postgres ready from cache");
    return;
  }

  const tmpOut = `${cacheOut}.tmp`;
  const rawTarGz = path.join(
    CACHE_DIR,
    `postgresql-${VERSIONS.postgres}-x86_64-unknown-linux-gnu.tar.gz`,
  );

  let packed = false;
  try {
    await downloadFile(URLS.postgresTarGz, rawTarGz);
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "tj-pg-"));
    try {
      await run("tar", ["-xzf", rawTarGz, "--strip-components=1", "-C", stage]);
      await run("tar", ["-czf", tmpOut, "-C", stage, "."]);
      packed = true;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
      if (process.env.CI) fs.rmSync(rawTarGz, { force: true });
    }
  } catch (err) {
    console.warn(`[binaries] GitHub Releases Postgres failed (${err.message}), trying Maven fallback...`);
    fs.rmSync(tmpOut, { force: true });
  }

  if (!packed) {
    const rawJar = path.join(
      CACHE_DIR,
      `embedded-postgres-${VERSIONS.postgres}.jar`,
    );
    await downloadFile(URLS.postgresJarFallback, rawJar);
    const tmpTxz = `${tmpOut}.txz`;
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "tj-pg-jar-"));
    try {
      await run("python3", [
        "-c",
        `
import zipfile, sys
jar_path, out_path = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(jar_path, "r") as z:
    txz = [n for n in z.namelist() if n.endswith(".txz")]
    if not txz:
        raise RuntimeError("No .txz entry found inside jar")
    with z.open(txz[0]) as src, open(out_path, "wb") as dst:
        while True:
            chunk = src.read(1024 * 1024)
            if not chunk:
                break
            dst.write(chunk)
`,
        rawJar,
        tmpTxz,
      ]);
      await run("tar", ["-xJf", tmpTxz, "-C", stage]);
      await run("tar", ["-czf", tmpOut, "-C", stage, "."]);
    } finally {
      fs.rmSync(tmpTxz, { force: true });
      fs.rmSync(stage, { recursive: true, force: true });
      if (process.env.CI) fs.rmSync(rawJar, { force: true });
    }
  }

  if (process.env.CI) {
    fs.renameSync(tmpOut, outArchive);
  } else {
    fs.renameSync(tmpOut, cacheOut);
    fs.copyFileSync(cacheOut, outArchive);
  }
  console.log(
    `[binaries] postgres packed (${(fs.statSync(outArchive).size / 1048576).toFixed(1)} MB)`,
  );
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export async function prepareAllBinaries() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.mkdirSync(ARCHIVES_DIR, { recursive: true });
  await preparePostgres();
  return VERSIONS;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  prepareAllBinaries().catch((err) => {
    console.error("[binaries] failed:", err);
    process.exit(1);
  });
}
