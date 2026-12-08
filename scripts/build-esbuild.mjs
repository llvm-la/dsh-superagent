/** loongarch64 fallback build: tsdown/rolldown needs wasm SIMD, which this platform's Node lacks.
 * Produces the same `lib/` layout as `tsdown` (minus `.d.ts`, which only x86/CI needs). */
import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'

mkdirSync('lib', { recursive: true })

// Mirrors the first tsdown config: node ESM entries, DeepSeek packages and runtime deps stay external.
await build({
  entryPoints: { index: 'src/index.ts', 'github-watch': 'src/sources/github.ts',
    'feishu-watch': 'src/sources/feishu.ts', 'gitlab-watch': 'src/sources/gitlab.ts' },
  outdir: 'lib', bundle: true, format: 'esm', platform: 'node', target: 'es2024', sourcemap: false,
  external: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-api-session-controller',
    '@deepseek-ai/dsh-attachment', '@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-layout',
    '@deepseek-ai/dsh-client-ui-plugin-manager', '@deepseek-ai/dsh-client-ui-renderer', '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-sidebar', '@deepseek-ai/dsh-client-ui-slots', '@deepseek-ai/dsh-client-ui-workspace',
    '@deepseek-ai/dsh-host-webserver', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-permission-presets',
    '@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-persistence', '@deepseek-ai/dsh-settings',
    '@deepseek-ai/dsh-skill', '@deepseek-ai/dsh-subprocess', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-workspace', '@deepseek-ai/schemastery', 'zod', 'proper-lockfile'], logLevel: 'info',
})

// Mirrors the second tsdown config: the panel as one browser CJS file under the DSH module loader.
// tsdown's `intro` (which defines `module`/`exports` for the factory body) has no esbuild equivalent —
// it is prepended through the banner; without it the factory dies on `return module.exports`.
await build({
  entryPoints: { client: 'src/client/index.tsx' },
  outdir: 'lib', bundle: true, format: 'cjs', platform: 'browser', target: 'es2022', sourcemap: false,
  external: ['react', 'react/jsx-runtime', 'react-dom'],
  loader: { '.css': 'text' },
  banner: { js: 'window.__ModuleLoader__.load({ id: "dsh-superagent", factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;' },
  footer: { js: 'return module.exports; } });' },
  logLevel: 'info',
})

console.log('esbuild build complete: lib/')
