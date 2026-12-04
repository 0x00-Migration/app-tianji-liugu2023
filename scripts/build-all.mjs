#!/usr/bin/env node
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareAllBinaries, sha256File } from "./prepare-binaries.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const UPSTREAM_DIR = path.join(PROJECT_ROOT, "upstream");
const PATCHES_DIR = path.join(PROJECT_ROOT, "patches");
const CACHE_DIR = path.join(PROJECT_ROOT, ".cache");
const BUNDLE_DIR = path.join(PROJECT_ROOT, "runtime-bundle", "_tianji_bundle");
const ARCHIVES_DIR = path.join(BUNDLE_DIR, "archives");
const PUBLIC_ROOT = path.join(PROJECT_ROOT, "public");

const UPSTREAM_REPO = "https://github.com/msgbyte/tianji.git";
const UPSTREAM_COMMIT = "c59b1e9993763521f9b0e2b9fa3a8117dbd466e9";

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: "inherit",
      ...opts,
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command failed (${code}): ${cmd} ${args.join(" ")}`));
    });
  });
}

function removeIfExists(p) {
  if (fs.existsSync(p)) {
    fs.rmSync(p, { recursive: true, force: true });
  }
}

function hashInputs() {
  const hash = crypto.createHash("sha256");
  hash.update(`upstream:${UPSTREAM_COMMIT}\n`);
  if (fs.existsSync(PATCHES_DIR)) {
    const patchFiles = fs
      .readdirSync(PATCHES_DIR)
      .filter((f) => f.endsWith(".patch"))
      .sort();
    for (const f of patchFiles) {
      hash.update(`${f}:${fs.readFileSync(path.join(PATCHES_DIR, f), "utf8")}\n`);
    }
  }
  hash.update("build-v3\n");
  return hash.digest("hex").slice(0, 16);
}

async function ensureUpstreamDir(stageDir) {
  if (fs.existsSync(path.join(UPSTREAM_DIR, "package.json"))) {
    console.log("[build] copying upstream sources to build stage...");
    const skipTop = new Set([
      ".git",
      "node_modules",
      "website",
      "reporter",
      "example",
      "docs",
      "apps",
      "skills",
    ]);
    fs.mkdirSync(stageDir, { recursive: true });
    for (const entry of fs.readdirSync(UPSTREAM_DIR)) {
      if (skipTop.has(entry)) continue;
      fs.cpSync(path.join(UPSTREAM_DIR, entry), path.join(stageDir, entry), {
        recursive: true,
      });
    }
    return;
  }

  console.log("[build] upstream/ submodule not populated; cloning pinned commit...");
  await run("git", [
    "clone",
    "--depth",
    "1",
    "--branch",
    "v2.2.0",
    UPSTREAM_REPO,
    stageDir,
  ]);
  for (const d of [".git", "website", "reporter", "example", "docs", "apps", "skills"]) {
    removeIfExists(path.join(stageDir, d));
  }
}

async function applyPatches(stageDir) {
  if (!fs.existsSync(PATCHES_DIR)) return;
  const patches = fs
    .readdirSync(PATCHES_DIR)
    .filter((f) => f.endsWith(".patch"))
    .sort();
  for (const name of patches) {
    const patchPath = path.join(PATCHES_DIR, name);
    console.log(`[build] applying ${name}...`);
    await run("git", ["apply", "--ignore-whitespace", patchPath], {
      cwd: stageDir,
    });
  }
}

async function buildTianjiRuntime() {
  const srcHash = hashInputs();
  const cachedArchive = path.join(CACHE_DIR, `tianji-runtime-${srcHash}.tar.gz`);
  const outArchive = path.join(ARCHIVES_DIR, "tianji-linux-x64.tar.gz");

  if (!process.env.CI && fs.existsSync(cachedArchive) && fs.statSync(cachedArchive).size > 0) {
    fs.copyFileSync(cachedArchive, outArchive);
    console.log(`[build] tianji runtime ready from cache (${srcHash})`);
    return;
  }

  const stage = path.join(os.tmpdir(), "tianji-acde-build-stage");
  removeIfExists(stage);
  fs.mkdirSync(stage, { recursive: true });

  try {
    await ensureUpstreamDir(stage);
    await applyPatches(stage);

    // Narrow workspace to only the packages we need so bun install is fast & clean
    removeIfExists(path.join(stage, "pnpm-lock.yaml"));
    removeIfExists(path.join(stage, "pnpm-workspace.yaml"));
    const rootPkgPath = path.join(stage, "package.json");
    const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf8"));
    rootPkg.workspaces = [
      "src/shared",
      "src/server",
      "src/client",
      "src/tracker",
      "packages/client-sdk",
    ];
    // Preserve pnpm overrides and patchedDependencies for Bun
    if (rootPkg.pnpm?.overrides) {
      rootPkg.overrides = { ...(rootPkg.overrides || {}), ...rootPkg.pnpm.overrides };
    }
    if (rootPkg.pnpm?.patchedDependencies) {
      const patches = { ...rootPkg.pnpm.patchedDependencies };
      delete patches["@docusaurus/plugin-sitemap@3.7.0"];
      rootPkg.patchedDependencies = patches;
    }
    rootPkg.trustedDependencies = [
      "@prisma/client",
      "@prisma/engines",
      "prisma",
      "esbuild",
    ];
    rootPkg.devDependencies = {
      ...(rootPkg.devDependencies || {}),
      terser: "^5.36.0",
      immer: "^10.1.1",
    };
    delete rootPkg.pnpm;
    fs.writeFileSync(rootPkgPath, JSON.stringify(rootPkg, null, 2) + "\n");

    // Ensure zustand/middleware/immer optional peer dep `immer` is resolved by client Vite build
    const clientPkgPath = path.join(stage, "src/client/package.json");
    const clientPkg = JSON.parse(fs.readFileSync(clientPkgPath, "utf8"));
    clientPkg.dependencies = { ...(clientPkg.dependencies || {}), immer: "^10.1.1" };
    fs.writeFileSync(clientPkgPath, JSON.stringify(clientPkg, null, 2) + "\n");

    // Strip workspace postinstall scripts that invoke `pnpm`; we run build & prisma generate explicitly below
    for (const rel of ["src/shared/package.json", "src/server/package.json"]) {
      const p = path.join(stage, rel);
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      if (j.scripts?.postinstall) {
        delete j.scripts.postinstall;
        fs.writeFileSync(p, JSON.stringify(j, null, 2) + "\n");
      }
    }

    // Ensure prisma schema targets linux openssl 3.0.x & 1.1.x so any Dopame OS glibc distro works
    const prismaSchemaPath = path.join(stage, "src/server/prisma/schema.prisma");
    let prismaSchema = fs.readFileSync(prismaSchemaPath, "utf8");
    if (!prismaSchema.includes("binaryTargets")) {
      prismaSchema = prismaSchema.replace(
        'provider = "prisma-client-js"',
        'provider      = "prisma-client-js"\n  binaryTargets = ["native", "debian-openssl-3.0.x", "debian-openssl-1.1.x"]',
      );
      fs.writeFileSync(prismaSchemaPath, prismaSchema);
    }

    const buildEnv = {
      ...process.env,
      NODE_ENV: "development",
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
      PRISMA_SKIP_POSTINSTALL_GENERATE: "1",
      NODE_OPTIONS: "--max-old-space-size=4096",
      VITE_VERSION: "2.2.0",
    };

    console.log("[build] installing Tianji workspace dependencies with Bun...");
    await run("bun", ["install", "--no-save"], { cwd: stage, env: buildEnv });

    console.log("[build] building @tianji/shared...");
    await run("bun", ["run", "build"], {
      cwd: path.join(stage, "src/shared"),
      env: buildEnv,
    });

    console.log("[build] generating Prisma client & Zod schemas...");
    await run("bun", ["x", "prisma", "generate"], {
      cwd: path.join(stage, "src/server"),
      env: buildEnv,
    });

    console.log("[build] building tracker.js...");
    await run("bun", ["scripts/build-tracker.ts"], {
      cwd: stage,
      env: buildEnv,
    });

    console.log("[build] building Tianji client (Vite SPA)...");
    await run("bun", ["run", "build"], {
      cwd: path.join(stage, "src/client"),
      env: { ...buildEnv, NODE_ENV: "production" },
    });

    console.log("[build] building Tianji server (tsc)...");
    await run("bun", ["run", "build"], {
      cwd: path.join(stage, "src/server"),
      env: buildEnv,
    });

    // Assemble clean runtime-only tree
    console.log("[build] staging production runtime...");
    const runtimeStage = path.join(os.tmpdir(), "tianji-acde-runtime-stage");
    removeIfExists(runtimeStage);
    fs.mkdirSync(runtimeStage, { recursive: true });

    try {
      // Copy compiled server, shared, public SPA, prisma schema & migrations
      fs.cpSync(path.join(stage, "src/server/dist"), path.join(runtimeStage, "src/server/dist"), {
        recursive: true,
      });
      fs.cpSync(path.join(stage, "src/server/public"), path.join(runtimeStage, "src/server/public"), {
        recursive: true,
      });
      fs.cpSync(path.join(stage, "src/server/prisma/schema.prisma"), path.join(runtimeStage, "src/server/prisma/schema.prisma"));
      fs.cpSync(path.join(stage, "src/server/prisma/migrations"), path.join(runtimeStage, "src/server/prisma/migrations"), {
        recursive: true,
      });
      fs.cpSync(path.join(stage, "src/server/package.json"), path.join(runtimeStage, "src/server/package.json"));
      fs.cpSync(path.join(stage, "src/shared/dist"), path.join(runtimeStage, "src/shared/dist"), {
        recursive: true,
      });
      fs.cpSync(path.join(stage, "src/shared/package.json"), path.join(runtimeStage, "src/shared/package.json"));
      if (fs.existsSync(path.join(stage, "scripts/install.sh"))) {
        fs.mkdirSync(path.join(runtimeStage, "scripts"), { recursive: true });
        fs.cpSync(
          path.join(stage, "scripts/install.sh"),
          path.join(runtimeStage, "scripts/install.sh"),
        );
      }

      // Build clean server-only production node_modules (zero client/storybook/playwright bloat!)
      const runtimePatchedDeps = {};
      if (rootPkg.patchedDependencies) {
        for (const [k, v] of Object.entries(rootPkg.patchedDependencies)) {
          if (!k.startsWith("zod-prisma")) runtimePatchedDeps[k] = v;
        }
      }
      if (Object.keys(runtimePatchedDeps).length > 0 && fs.existsSync(path.join(stage, "patches"))) {
        fs.cpSync(path.join(stage, "patches"), path.join(runtimeStage, "patches"), {
          recursive: true,
        });
      }
      const runtimeRootPkg = {
        name: "tianji-runtime",
        private: true,
        type: "module",
        workspaces: ["src/shared", "src/server"],
        overrides: rootPkg.overrides || {},
        trustedDependencies: [
          "@prisma/client",
          "@prisma/engines",
          "prisma",
          "esbuild",
        ],
        ...(Object.keys(runtimePatchedDeps).length > 0
          ? { patchedDependencies: runtimePatchedDeps }
          : {}),
      };
      fs.writeFileSync(
        path.join(runtimeStage, "package.json"),
        JSON.stringify(runtimeRootPkg, null, 2) + "\n",
      );

      // Strip devDependencies from server & shared package.json for prod install
      for (const rel of ["src/server/package.json", "src/shared/package.json"]) {
        const p = path.join(runtimeStage, rel);
        const j = JSON.parse(fs.readFileSync(p, "utf8"));
        delete j.devDependencies;
        delete j.scripts?.postinstall;
        fs.writeFileSync(p, JSON.stringify(j, null, 2) + "\n");
      }

      console.log("[build] installing production server dependencies...");
      await run("bun", ["install", "--production", "--no-save"], {
        cwd: runtimeStage,
        env: { ...buildEnv, NODE_ENV: "production" },
      });
      removeIfExists(path.join(runtimeStage, "patches"));

      // Strip dev-only prisma generators (json/zod) in runtime schema and run `prisma generate`
      // directly inside runtimeStage so @prisma/client resolves its generated client & Linux engines
      const rtSchemaPath = path.join(runtimeStage, "src/server/prisma/schema.prisma");
      let rtSchema = fs.readFileSync(rtSchemaPath, "utf8").replace(/\r\n/g, "\n");
      rtSchema = rtSchema
        .replace(/generator\s+json\s*\{[\s\S]*?\}\s*/g, "")
        .replace(/generator\s+zod\s*\{[\s\S]*?\}\s*/g, "");
      fs.writeFileSync(rtSchemaPath, rtSchema);

      console.log("[build] generating production @prisma/client inside runtime stage...");
      await run("bun", ["x", "prisma", "generate"], {
        cwd: path.join(runtimeStage, "src/server"),
        env: { ...buildEnv, NODE_ENV: "production" },
      });

      // Strip source maps and unused files from server dist
      const stripMaps = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) stripMaps(full);
          else if (e.name.endsWith(".map") || e.name.endsWith(".d.ts")) {
            fs.rmSync(full, { force: true });
          }
        }
      };
      stripMaps(path.join(runtimeStage, "src/server/dist"));

      // Strip non-linux prisma engines & unnecessary caches from node_modules
      const pruneEngines = (dir) => {
        if (!fs.existsSync(dir)) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            pruneEngines(full);
          } else if (
            /(darwin|windows|rhel|linux-arm64|linux-musl)/.test(e.name) &&
            /(engine|libquery_engine)/.test(e.name)
          ) {
            fs.rmSync(full, { force: true });
          }
        }
      };
      pruneEngines(path.join(runtimeStage, "node_modules/.prisma"));
      pruneEngines(path.join(runtimeStage, "node_modules/@prisma/engines"));

      console.log("[build] packing tianji-linux-x64.tar.gz...");
      const tmpArchive = path.join(os.tmpdir(), `tianji-runtime-${srcHash}-${process.pid}.tar.gz`);
      await run("tar", ["-czf", tmpArchive, "-C", runtimeStage, "."]);
      if (!process.env.CI) {
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        fs.copyFileSync(tmpArchive, cachedArchive);
      }
      fs.copyFileSync(tmpArchive, outArchive);
      fs.rmSync(tmpArchive, { force: true });
      console.log(
        `[build] tianji runtime packed (${(fs.statSync(outArchive).size / 1048576).toFixed(1)} MB)`,
      );
    } finally {
      removeIfExists(runtimeStage);
    }
  } finally {
    removeIfExists(stage);
  }
}

async function syncFrontendAssetsToPublic(tianjiArchive) {
  // Dopame OS (libacde) requires all <script type="module"> scripts and dynamic ES module
  // chunks to be served as local static files from .acde/web/ (copied from public/ by acdev build).
  // We sync all Vite-built public assets EXCEPT index.html (index.html is served by server.ts
  // so it can display the boot loading screen and inject acde-actions-bridge.js + desktop-bar.js).
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "tj-pub-"));
  try {
    await run("tar", ["-xzf", tianjiArchive, "-C", stage, "./src/server/public"]);
    const builtPublic = path.join(stage, "src/server/public");
    fs.mkdirSync(PUBLIC_ROOT, { recursive: true });

    // Remove previously synced built assets while preserving our own acde-actions-bridge.js
    const keepFiles = new Set(["acde-actions-bridge.js"]);
    for (const entry of fs.readdirSync(PUBLIC_ROOT)) {
      if (keepFiles.has(entry)) continue;
      removeIfExists(path.join(PUBLIC_ROOT, entry));
    }

    for (const entry of fs.readdirSync(builtPublic)) {
      if (entry === "index.html") continue;
      fs.cpSync(path.join(builtPublic, entry), path.join(PUBLIC_ROOT, entry), {
        recursive: true,
      });
    }
    console.log("[build] synced Vite ES module assets & tracker.js into public/");
  } finally {
    removeIfExists(stage);
  }
}

async function main() {
  if (process.env.SKIP_TIANJI_BUILD === "1") {
    console.log("[build] SKIP_TIANJI_BUILD=1, skipping.");
    return;
  }

  fs.mkdirSync(ARCHIVES_DIR, { recursive: true });
  const t0 = Date.now();

  const versions = await prepareAllBinaries();
  await buildTianjiRuntime();
  await syncFrontendAssetsToPublic(path.join(ARCHIVES_DIR, "tianji-linux-x64.tar.gz"));

  const archiveFiles = ["postgres-linux-x64.tar.gz", "tianji-linux-x64.tar.gz"];
  const archives = {};
  const overallHash = crypto.createHash("sha256");
  for (const name of archiveFiles) {
    const fp = path.join(ARCHIVES_DIR, name);
    const sha = sha256File(fp);
    const size = fs.statSync(fp).size;
    archives[name] = { sha256: sha, size };
    overallHash.update(`${name}:${sha}\n`);
  }

  const manifest = {
    buildId: overallHash.digest("hex").slice(0, 16),
    builtAt: new Date().toISOString(),
    versions,
    archives,
  };

  fs.writeFileSync(
    path.join(BUNDLE_DIR, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(
    `[build] all Tianji bundle artifacts ready in ${elapsed}s (buildId=${manifest.buildId})`,
  );
}

main().catch((err) => {
  console.error("[build] failed:", err);
  process.exit(1);
});
