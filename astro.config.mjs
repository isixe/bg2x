// @ts-check
import { defineConfig } from 'astro/config';
import vue from '@astrojs/vue';
import tailwind from '@tailwindcss/vite';
import { prepareOrtWasm } from './scripts/prepare-wasm.mjs';

/**
 * ONNX Runtime references its ~27 MiB wasm binary through
 * `new URL(..., import.meta.url)`, which Vite would emit into `dist/_astro`.
 * Cloudflare Pages rejects files over 25 MiB, so the app instead loads the
 * gzip-compressed copy in `public/wasm` (built by scripts/prepare-wasm.mjs)
 * and compiles it from memory via `ort.env.wasm.wasmBinary`. Drop the raw
 * asset from the bundle so it never reaches `dist/`.
 */
/** @returns {NonNullable<import('astro').ViteUserConfig['plugins']>[number]} */
function dropUncompressedOrtWasm() {
  return {
    name: 'bg2x-drop-uncompressed-ort-wasm',
    enforce: 'post',
    generateBundle(_options, bundle) {
      for (const [fileName, output] of Object.entries(bundle)) {
        if (
          output.type === 'asset' &&
          fileName.includes('ort-wasm') &&
          fileName.endsWith('.wasm')
        ) {
          delete bundle[fileName];
        }
      }
    },
  };
}

/**
 * Generate the compressed ORT wasm before Astro copies `public/` or serves dev requests.
 * @returns {NonNullable<import('astro').ViteUserConfig['plugins']>[number]}
 */
function gzipOrtWasm() {
  return {
    name: 'bg2x-gzip-ort-wasm',
    buildStart() {
      prepareOrtWasm();
    },
  };
}

// https://astro.build/config
export default defineConfig({
  integrations: [vue({ appEntrypoint: '/src/pages/_app' })],
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  vite: {
    plugins: [tailwind(), gzipOrtWasm(), dropUncompressedOrtWasm()],
    build: {
      rollupOptions: {
        output: {
          assetFileNames: '_astro/[name]-[hash][extname]',
        },
      },
    },
    resolve: {
      alias: {
        // Use the native WebGPU EP bundle (with Asyncify WASM) instead of the
        // deprecated JSEP bundle that the package root resolves to.
        'onnxruntime-web': 'onnxruntime-web/webgpu',
      },
    },
    optimizeDeps: {
      exclude: ['onnxruntime-web', 'onnxruntime-web/webgpu'],
    },
    ssr: {
      // Bundle vue-i18n during SSR so vite `define` values (e.g. __VUE_PROD_DEVTOOLS__)
      // are applied; the raw ESM dist references them as bare identifiers.
      noExternal: ['vue-i18n'],
    },
    define: {
      __VUE_PROD_DEVTOOLS__: false,
    },
  }
});
