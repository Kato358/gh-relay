// Build: bundle to dist/worker.js (for `wrangler deploy` or pasting into the
// Cloudflare dashboard). Inline assets (display font, favicon.ico, homepage
// CSS & client JS) are minified and embedded directly into the single bundle.

import { build, transform } from 'esbuild';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const OUT = 'dist';

const inlineMinifiedAssets = {
  name: 'inline-minified-assets',
  setup(buildApi) {
    // `?raw` JS modules (e.g. `src/home-client.js?raw`) are minified and
    // embedded as plain strings for inline `<script>` injection.
    buildApi.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: path.resolve(args.resolveDir, args.path.slice(0, -4)),
      namespace: 'raw-minified-js',
    }));
    buildApi.onLoad({ filter: /.*/, namespace: 'raw-minified-js' }, async (args) => {
      const source = await readFile(args.path, 'utf8');
      const { code } = await transform(source, {
        loader: 'js',
        minify: true,
        charset: 'utf8',
        target: 'es2018',
      });
      return { contents: code.trim(), loader: 'text' };
    });

    // `.css` files are minified and embedded as plain strings for inline `<style>`.
    buildApi.onLoad({ filter: /\.css$/ }, async (args) => {
      const source = await readFile(args.path, 'utf8');
      const { code } = await transform(source, {
        loader: 'css',
        minify: true,
        charset: 'utf8',
      });
      return { contents: code.trim(), loader: 'text' };
    });
  },
};

await mkdir(OUT, { recursive: true });

const result = await build({
  entryPoints: ['worker.js'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  minify: true,
  charset: 'utf8',
  sourcemap: false,
  legalComments: 'none',
  loader: { '.woff2': 'base64', '.ico': 'base64' },
  plugins: [inlineMinifiedAssets],
  outfile: `${OUT}/worker.js`,
  metafile: true,
  write: true,
});

const bytes = (await stat(`${OUT}/worker.js`)).size;
const gz = gzipSync(await readFile(`${OUT}/worker.js`)).length;
const inputs = Object.keys(result.metafile.inputs).sort();
console.log(`dist/worker.js  ${(bytes / 1024).toFixed(1)} KB raw  ${(gz / 1024).toFixed(1)} KB gzip`);
console.log(`${inputs.length} modules: ${inputs.join(', ')}`);
