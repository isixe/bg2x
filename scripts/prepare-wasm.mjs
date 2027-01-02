#!/usr/bin/env node
// Compress ONNX Runtime's WebAssembly binary into `public/wasm/*.wasm.gz`.
// Cloudflare Pages rejects any single file over 25 MiB and the raw
// ort-wasm-simd-threaded.jsep.wasm is ~27 MiB (its gzip copy is ~6.4 MiB).
// The app fetches and gunzips it at runtime via DecompressionStream.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const WASM_NAME = 'ort-wasm-simd-threaded.jsep.wasm';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function resolveWasmSource() {
  const require = createRequire(import.meta.url);
  try {
    const entry = require.resolve('onnxruntime-web');
    const candidate = join(dirname(entry), WASM_NAME);
    if (existsSync(candidate)) return candidate;
  } catch {
    /* fall through to pnpm store lookup */
  }

  const pnpmDir = join(repoRoot, 'node_modules', '.pnpm');
  if (existsSync(pnpmDir)) {
    for (const name of readdirSync(pnpmDir)) {
      if (!name.startsWith('onnxruntime-web@')) continue;
      const candidate = join(pnpmDir, name, 'node_modules', 'onnxruntime-web', 'dist', WASM_NAME);
      if (existsSync(candidate)) return candidate;
    }
  }

  throw new Error(`Could not find ${WASM_NAME} in node_modules. Run pnpm install first.`);
}

export function prepareOrtWasm() {
  const sourcePath = resolveWasmSource();
  const outDir = join(repoRoot, 'public', 'wasm');
  const outPath = join(outDir, `${WASM_NAME}.gz`);

  if (existsSync(outPath) && statSync(outPath).mtimeMs >= statSync(sourcePath).mtimeMs) {
    return outPath;
  }

  const wasm = readFileSync(sourcePath);
  const gz = gzipSync(wasm, { level: 9 });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(outPath, gz);

  const mib = (bytes) => (bytes / 1024 / 1024).toFixed(2);
  console.log(
    `[wasm] ${mib(wasm.length)} MiB -> public/wasm/${WASM_NAME}.gz (${mib(gz.length)} MiB)`,
  );
  return outPath;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareOrtWasm();
}
