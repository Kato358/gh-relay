// Node test loader: matches the esbuild asset pipeline so `node --test` runs
// the real Worker module directly from source without a prior build step.
// - `.woff2` / `.ico` -> default export base64 string
// - `.css` / `*?raw`  -> default export utf8 text string

import { readFile } from 'node:fs/promises';

export async function load(url, context, nextLoad) {
  const parsed = new URL(url);

  if (parsed.search === '?raw') {
    parsed.search = '';
    const text = await readFile(parsed, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: `export default ${JSON.stringify(text)};`,
    };
  }

  if (parsed.pathname.endsWith('.css')) {
    const text = await readFile(parsed, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: `export default ${JSON.stringify(text)};`,
    };
  }

  if (parsed.pathname.endsWith('.woff2') || parsed.pathname.endsWith('.ico')) {
    const bytes = await readFile(parsed);
    return {
      format: 'module',
      shortCircuit: true,
      source: `export default ${JSON.stringify(bytes.toString('base64'))};`,
    };
  }

  return nextLoad(url, context);
}
