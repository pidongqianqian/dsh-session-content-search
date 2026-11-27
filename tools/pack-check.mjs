/**
 * Assert what `npm publish` would actually ship.
 *
 *   npm run pack:check
 *
 * Guards the `files` whitelist: the tarball must contain the runtime package
 * and nothing from the repository's tests or tooling.
 */
import { execFileSync } from 'node:child_process'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

/** Every file the published package must contain, and nothing else. */
const EXPECTED = [
  'LICENSE',
  'README.md',
  'client.js',
  'cordis.patch.yml',
  'docs/DETAIL.md',
  'icon.svg',
  'index.js',
  'locale/en.json',
  'locale/zh.json',
  'package.json',
]

/** Paths that must never be published, whatever `files` says. */
const FORBIDDEN = [/^test\//u, /^tools\//u, /^\.github\//u, /\.tgz$/u, /node_modules\//u, /^settings\.json$/u]

// `npm` is a shell script on POSIX but `npm.cmd` on Windows, where spawning the
// bare name fails with ENOENT. Prefer the interpreter npm itself was started
// with (`npm run pack:check` sets this), and fall back to a shell otherwise.
const npmCli = process.env.npm_execpath
const [command, args, shell] = npmCli === undefined
  ? ['npm', ['pack', '--dry-run', '--json'], process.platform === 'win32']
  : [process.execPath, [npmCli, 'pack', '--dry-run', '--json'], false]
const raw = execFileSync(command, args, { cwd: root, encoding: 'utf8', shell })
const [report] = JSON.parse(raw)
const files = report.files.map(file => file.path).sort()

const problems = []
for (const expected of EXPECTED) {
  if (!files.includes(expected)) problems.push(`missing: ${expected}`)
}
for (const file of files) {
  if (EXPECTED.includes(file)) continue
  const forbidden = FORBIDDEN.find(pattern => pattern.test(file))
  problems.push(forbidden === undefined ? `unexpected: ${file}` : `forbidden: ${file}`)
}

if (problems.length > 0) {
  console.error('pack:check failed')
  for (const problem of problems) console.error(`  ✗ ${problem}`)
  process.exitCode = 1
} else {
  console.log(`pack:check ok — ${files.length} files, ${(report.size / 1024).toFixed(1)} kB packed`)
  for (const file of files) console.log(`  ${file}`)
}
