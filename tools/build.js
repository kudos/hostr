// Bundle the tools into self-contained files so the host that runs them
// (storage-01) needs nothing but Node: no checkout, no node_modules.
import { build } from 'esbuild';

await build({
  entryPoints: ['tools/archive.js', 'tools/export-index.js', 'tools/request-service.js'],
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  // Some AWS SDK dependencies still require() Node built-ins.
  banner: { js: 'import { createRequire } from \'node:module\'; const require = createRequire(import.meta.url);' },
  // pg's optional native binding.
  external: ['pg-native'],
  logLevel: 'info',
});
