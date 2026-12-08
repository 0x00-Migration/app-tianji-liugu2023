#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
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

// Core glibc / shell / compiler runtime libraries that must come from the host OS
// (Bundling older libreadline/libtinfo would break /bin/sh spawned by initdb on newer distros)
const SYSTEM_LIB_PREFIXES = [
  "linux-vdso.so",
  "ld-linux",
  "libc.so",
  "libm.so",
  "libdl.so",
  "librt.so",
  "libpthread.so",
  "libresolv.so",
  "libstdc++.so",
  "libgcc_s.so",
  "libnss_",
  "libnsl.so",
  "libutil.so",
  "libreadline.so",
  "libtinfo.so",
  "libncurses",
];

function isSystemCoreLib(soname) {
  return SYSTEM_LIB_PREFIXES.some((p) => soname.startsWith(p));
}

function parseLddOutput(output) {
  const libs = [];
  const missing = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const notFound = line.match(/^(\S+)\s+=>\s+not found$/);
    if (notFound) {
      missing.push(notFound[1]);
      continue;
    }
    const resolved = line.match(/^(\S+)\s+=>\s+(\/\S+)\s+\(/);
    if (resolved) {
      // Some distros (e.g. Nix-based Dopame OS) list the loader by absolute path:
      // "/nix/store/.../ld-linux-x86-64.so.2 => ...". Use the file name as the soname.
      libs.push({ soname: path.basename(resolved[1]), resolvedPath: resolved[2] });
    }
  }
  return { libs, missing };
}

function bundleLinuxSharedLibs(stageDir) {
  if (process.platform !== "linux") {
    console.warn(
      "[binaries] non-Linux build host detected; skipping Linux shared-lib bundling (CI on Linux will bundle them).",
    );
    return;
  }

  const libDir = path.join(stageDir, "lib");
  fs.mkdirSync(libDir, { recursive: true });
  const env = {
    ...process.env,
    LD_LIBRARY_PATH: `${libDir}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ""}`,
  };

  const queue = [
    path.join(stageDir, "bin", "initdb"),
    path.join(stageDir, "bin", "postgres"),
    path.join(stageDir, "bin", "pg_ctl"),
    path.join(libDir, "libpq.so.5"),
  ].filter((p) => fs.existsSync(p));

  const inspected = new Set();
  const copied = new Set();

  while (queue.length > 0) {
    const target = queue.shift();
    if (!target || inspected.has(target)) continue;
    inspected.add(target);

    let out = "";
    try {
      out = execFileSync("ldd", [target], { env, encoding: "utf8" });
    } catch {
      continue;
    }

    const { libs } = parseLddOutput(out);
    for (const { soname, resolvedPath } of libs) {
      if (isSystemCoreLib(soname)) continue;
      if (resolvedPath.startsWith(libDir + path.sep)) continue;

      const dest = path.join(libDir, soname);
      if (!fs.existsSync(dest)) {
        const realSrc = fs.realpathSync(resolvedPath);
        fs.copyFileSync(realSrc, dest);
        copied.add(soname);
        queue.push(dest);
      }
    }
  }

  // Ensure OpenSSL 3 runtime libs are present for Prisma engines as well
  for (const sslName of ["libssl.so.3", "libcrypto.so.3"]) {
    const dest = path.join(libDir, sslName);
    if (fs.existsSync(dest)) continue;
    const candidates = [
      `/usr/lib/x86_64-linux-gnu/${sslName}`,
      `/lib/x86_64-linux-gnu/${sslName}`,
      `/usr/lib64/${sslName}`,
      `/usr/lib/${sslName}`,
    ];
    const found = candidates.find((p) => fs.existsSync(p));
    if (found) {
      fs.copyFileSync(fs.realpathSync(found), dest);
      copied.add(sslName);
    }
  }

  // Verify zero unresolved shared libraries for initdb & postgres
  for (const binName of ["initdb", "postgres"]) {
    const binPath = path.join(stageDir, "bin", binName);
    const out = execFileSync("ldd", [binPath], { env, encoding: "utf8" });
    const { missing } = parseLddOutput(out);
    if (missing.length > 0) {
      throw new Error(
        `Unresolved shared libraries for ${binName}: ${missing.join(", ")}`,
      );
    }
  }

  console.log(
    `[binaries] bundled ${copied.size} shared libraries into postgres/lib: ${[...copied].sort().join(", ")}`,
  );
}

export async function preparePostgres() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.mkdirSync(ARCHIVES_DIR, { recursive: true });

  const outArchive = path.join(ARCHIVES_DIR, "postgres-linux-x64.tar.gz");
  const cacheOut = path.join(
    CACHE_DIR,
    `postgres-${VERSIONS.postgres}-linux-x64-selfcontained.tar.gz`,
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
      bundleLinuxSharedLibs(stage);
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
      bundleLinuxSharedLibs(stage);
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
