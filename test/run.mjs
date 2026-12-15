/**
 * Host-side checks for the derived index: segmentation, extraction, the
 * session index, file names, opt-in file contents, settings, and the session
 * directory resolution.
 *
 * Run with: node test/run.mjs
 */
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_CONTENT_EXTENSIONS, DEFAULT_SETTINGS, SessionTextIndex, extractDocuments, loadSettings, looksBinary,
  looksGenerated, matchExpression, normalizeSettings, openIndex, resolveOptions, routeRejection, saveSettings,
  segment, sessionCwd, snippetOf, walkFiles,
} from '../index.js'

const failures = []
let checks = 0

/**
 * Record one assertion.
 * @param label - check name.
 * @param condition - whether it held.
 * @param detail - extra context on failure.
 */
function check(label, condition, detail) {
  checks++
  if (!condition) failures.push(`${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

const temp = mkdtempSync(join(tmpdir(), 'scs-test-'))

// ── segmentation ────────────────────────────────────────────────────────────
check('cjk bigrams', segment('定时任务') === '定时 时任 任务', segment('定时任务'))
check('mixed text keeps words', segment('修 LoRaWAN 的 E900') === '修 lorawan 的 e900', segment('修 LoRaWAN 的 E900'))
check('single cjk char stays', segment('灯') === '灯')
check('punctuation splits runs', segment('好的。继续') === '好的 继续', segment('好的。继续'))
check('query is an AND of bigrams', matchExpression('定时任务') === '"定时" "时任" "任务"', matchExpression('定时任务'))
check('trailing latin word prefix-matches', matchExpression('lora') === '"lora"*', matchExpression('lora'))
check('empty query has no expression', matchExpression('  ') === null)

// ── snippets ────────────────────────────────────────────────────────────────
const longText = `${'前'.repeat(40)}定时任务${'后'.repeat(80)}`
const excerpt = snippetOf(longText, '定时任务')
check('snippet clips both sides', excerpt.startsWith('…') && excerpt.endsWith('…'), excerpt)
check('snippet centers the match', excerpt.includes('定时任务'))
check('snippet can decline a head fallback', snippetOf('no match here', '定时任务', false) === '')

// ── extraction ──────────────────────────────────────────────────────────────
const events = [
  { type: 'user/message', seq: 1, time: 1_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看看定时任务为什么崩' }] } },
  { type: 'assistant/message', seq: 2, time: 2_000, data: { message: { content: [{ type: 'text', text: '先看 lorawan 解密那段' }, { type: 'tool-call', name: 'bash' }] } } },
  { type: 'tool/result', seq: 3, time: 3_000, data: { output: 'SHOULD NOT BE INDEXED' } },
  { type: 'user/message', seq: 4, time: 4_000, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'HARNESS NOTICE' }] } },
]
const documents = extractDocuments(events)
check('two documents', documents.length === 2, String(documents.length))
check('tool output excluded', !documents.some(document => document.text.includes('SHOULD NOT BE INDEXED')))
check('harness notice excluded', !documents.some(document => document.text.includes('HARNESS NOTICE')))
check('assistant text kept', documents.some(document => document.text.includes('lorawan')))

// ── session index ───────────────────────────────────────────────────────────
const db = openIndex(join(temp, 'sessions.sqlite'))
const logs = new Map([
  ['s1', { session: { createdAt: 1_000 }, events }],
  ['s2', { session: { createdAt: 1_000 }, events: [
    { type: 'user/message', seq: 1, time: 1_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '额度徽标的显示位置不对' }] } },
  ] }],
])
const revisions = new Map([['s1', 'r1'], ['s2', 'r1']])
const index = new SessionTextIndex(db, {
  readSession: async id => logs.get(String(id)),
  readTitleSnapshots: async ids => ids.map(id => ({
    sessionId: id, status: 'fulfilled', value: { title: { title: id === 's1' ? 'LoRaWAN 调试' : '额度徽标' } },
  })),
}, {
  list: async () => [...revisions.entries()].map(([id, revision]) => ({
    header: { id, createdAt: 1_000, cwd: '/tmp/ws' }, revision,
  })),
}, undefined, resolveOptions(DEFAULT_SETTINGS))

await index.sync()

const byPhrase = index.search('定时任务', 8, '')
check('chinese phrase finds the session', byPhrase.length === 1 && byPhrase[0].id === 's1', JSON.stringify(byPhrase))
check('title survives', byPhrase[0]?.title === 'LoRaWAN 调试', byPhrase[0]?.title)
check('snippet carries context', byPhrase[0]?.snippet.includes('定时任务'), byPhrase[0]?.snippet)
check('two-character query works', index.search('定时', 8, '').length === 1)
check('latin prefix works', index.search('lora', 8, '').length === 1)
check('second session found', index.search('额度', 8, '')[0]?.id === 's2')
check('exclude drops the current session', index.search('定时任务', 8, 's1').length === 0)
check('nonsense query is empty', index.search('zzzqqq', 8, '').length === 0)
check('fts operators are inert', index.search('" OR *', 8, '').length === 0)

revisions.set('s2', 'r2')
logs.set('s2', { session: { createdAt: 1_000 }, events: [
  { type: 'user/message', seq: 1, time: 2_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '改成定时任务之后再说' }] } },
] })
await index.sync()
check('revision change re-indexes', index.search('额度', 8, '').length === 0)
check('new text replaces old text', index.search('改成', 8, '').length === 1)
index.dispose()

// ── settings ────────────────────────────────────────────────────────────────
check('defaults: sessions and names on, contents off', (() => {
  const options = resolveOptions(DEFAULT_SETTINGS)
  return options.sessions && options.fileNames && options.fileContents === false
})(), JSON.stringify(resolveOptions(DEFAULT_SETTINGS)))
check('default extensions include markdown and code', (() => {
  const options = resolveOptions(DEFAULT_SETTINGS)
  return options.contentExtensions.has('md') && options.contentExtensions.has('ts') && options.contentExtensions.has('py')
})())
check('an empty extension list falls back to defaults', normalizeSettings({ contentExtensions: [] }).contentExtensions.length > 5)
check('extensions are sanitized and deduplicated', (() => {
  const normalized = normalizeSettings({ contentExtensions: ['.TS', 'ts', 'bad ext', '', 'c++'] })
  return normalized.contentExtensions.join(',') === 'ts,c++'
})(), JSON.stringify(normalizeSettings({ contentExtensions: ['.TS', 'ts', 'bad ext', '', 'c++'] }).contentExtensions))
check('roots must be absolute', (() => {
  const normalized = normalizeSettings({ roots: ['/a', 'relative', '/a'] })
  return normalized.roots.join(',') === '/a'
})(), JSON.stringify(normalizeSettings({ roots: ['/a', 'relative', '/a'] }).roots))
check('booleans coerce strictly', normalizeSettings({ sessions: 'yes' }).sessions === true
  && normalizeSettings({ fileContents: 1 }).fileContents === false)

// Directory filters are the user's choice, not a hard-coded list.
check('default skipped directories cover dependencies, caches, and in-project SDKs', (() => {
  const options = resolveOptions(DEFAULT_SETTINGS)
  return ['node_modules', 'vendor', 'third_party', 'cache', 'runtime', 'dist', 'obj', 'library', 'thinkphp']
    .every(name => options.ignore.has(name))
})(), [...resolveOptions(DEFAULT_SETTINGS).ignore].slice(0, 10).join(','))
check('uploads is not skipped by default', resolveOptions(DEFAULT_SETTINGS).ignore.has('uploads') === false)
check('the default extension list stays focused', DEFAULT_CONTENT_EXTENSIONS.length <= 50,
  String(DEFAULT_CONTENT_EXTENSIONS.length))
check('unticking a default directory stops skipping it', (() => {
  const options = resolveOptions({ skipDirectories: ['node_modules'] })
  return options.ignore.has('node_modules') && !options.ignore.has('runtime') && !options.ignore.has('vendor')
})(), [...resolveOptions({ skipDirectories: ['node_modules'] }).ignore].join(','))
check('an empty skip list skips nothing', resolveOptions({ skipDirectories: [] }).ignore.size === 0)
check('skip names are normalized and deduplicated', (() => {
  const normalized = normalizeSettings({ skipDirectories: ['./Vendor/', 'vendor', 'a/b', ''] })
  return normalized.skipDirectories.join(',') === 'vendor'
})(), JSON.stringify(normalizeSettings({ skipDirectories: ['./Vendor/', 'vendor', 'a/b', ''] }).skipDirectories))
check('a custom skip name reaches the walk', (() => {
  const options = resolveOptions({ skipDirectories: ['My_Cache'] })
  return options.ignore.has('my_cache')
})())

// Root restriction is opt-in and needs a list to take effect.
check('roots are ignored unless restriction is on', JSON.stringify(resolveOptions({ roots: ['/a'] }).roots) === '[]')
check('restriction turns the list on', JSON.stringify(resolveOptions({ restrictRoots: true, roots: ['/a'] }).roots) === '["/a"]')
check('restriction without a list falls back to defaults',
  JSON.stringify(resolveOptions({ restrictRoots: true, roots: [] }).roots) === '[]')

const settingsFile = join(temp, 'settings.json')
saveSettings(normalizeSettings({ fileContents: true, contentExtensions: ['md'] }), settingsFile)
const reloaded = loadSettings(settingsFile)
check('settings round trip', reloaded.fileContents === true && reloaded.contentExtensions.join(',') === 'md', JSON.stringify(reloaded))
check('a missing settings file falls back to defaults', loadSettings(join(temp, 'nope.json')).fileContents === false)

// ── helper predicates ───────────────────────────────────────────────────────
check('binary sniffing', looksBinary(Buffer.from([1, 0, 2])) && !looksBinary(Buffer.from('plain text')))
check('generated marker', looksGenerated('/* @generated by tool */\nbody'))
check('single-line output is generated', looksGenerated('x'.repeat(5000)))
check('an ordinary document is not generated', looksGenerated('# 标题\n正文\n') === false)

// ── route admission ─────────────────────────────────────────────────────────
const request = { headers: { host: '127.0.0.1:51142' }, url: '/dsh-session-content-search/api/search?q=x' }
check('an admitted caller passes', routeRejection({ get: () => ({ admit: () => ({ peer: {} }) }) }, request) === 0)
check('the connection rejection becomes the answer', routeRejection(
  { get: () => ({ admit: () => ({ rejection: 401 }) }) }, request,
) === 401)
check('a missing connection service fails closed', routeRejection({ get: () => undefined }, request) === 403)
check('a connection without admit fails closed', routeRejection({ get: () => ({}) }, request) === 403)
check('a throwing admit fails closed', routeRejection({ get: () => ({ admit: () => { throw new Error('x') } }) }, request) === 403)
check('an unexpected admission shape fails closed', routeRejection({ get: () => ({ admit: () => 'ok' }) }, request) === 403)
check('the request carries its headers and url to admit', (() => {
  let seen
  routeRejection({ get: () => ({ admit: (input) => { seen = input; return { peer: {} } } }) }, request)
  return seen.headers === request.headers && seen.url === request.url
})())

// ── file names ──────────────────────────────────────────────────────────────
const workspace = mkdtempSync(join(tmpdir(), 'scs-ws-'))
mkdirSync(join(workspace, 'src', 'nested'), { recursive: true })
mkdirSync(join(workspace, 'node_modules'), { recursive: true })
writeFileSync(join(workspace, 'README.md'), 'contents are never read for names\n')
writeFileSync(join(workspace, 'src', 'nested', 'marker-file.ts'), 'export const x = 1\n')
writeFileSync(join(workspace, '季度报告.docx'), 'document by name\n')
writeFileSync(join(workspace, '~$report.docx'), 'office lock file\n')
writeFileSync(join(workspace, '.DS_Store'), 'os junk\n')
writeFileSync(join(workspace, 'node_modules', 'hidden.js'), 'ignored directory\n')

const nameOptions = resolveOptions({ ...DEFAULT_SETTINGS, restrictRoots: true, roots: [workspace] })
const walked = await walkFiles(workspace, nameOptions)
check('walk skips ignored directories', walked.files.every(path => !path.includes('node_modules')), walked.files.join(','))
check('walk finds nested files', walked.files.some(path => path.endsWith('marker-file.ts')))
check('walk drops office lock files', walked.files.every(path => !path.includes('~$')))
check('walk drops OS junk', walked.files.every(path => !path.endsWith('.DS_Store')))

const nameDb = openIndex(join(temp, 'names.sqlite'))
const nameIndex = new SessionTextIndex(nameDb, {
  readSession: async () => undefined, readTitleSnapshots: async () => [],
}, { list: async () => [] }, undefined, nameOptions, () => [])
await nameIndex.sync()

check('file name is searchable', (await nameIndex.searchFiles('marker', 5, workspace))[0]?.path === 'src/nested/marker-file.ts')
check('document names are searchable', (await nameIndex.searchFiles('季度报告', 5, workspace))[0]?.path === '季度报告.docx')
check('name hits carry no excerpt', (await nameIndex.searchFiles('marker', 5, workspace))[0]?.snippet === undefined)
check('scoped to the given directory', (await nameIndex.searchFiles('marker', 5, join(workspace, 'src')))[0]?.path === 'nested/marker-file.ts')
check('no directory means no file hits', (await nameIndex.searchFiles('marker', 5, '')).length === 0)

// ── file contents (opt-in) ──────────────────────────────────────────────────
writeFileSync(join(workspace, 'notes.md'), '这里记录了定时任务的排查过程\n')
writeFileSync(join(workspace, 'photo.bin'), 'zzuntickedtoken only in a .bin file\n')
writeFileSync(join(workspace, 'generated.md'), '<!-- @generated -->\n定时任务 generated\n')

const contentOptions = resolveOptions({
  ...DEFAULT_SETTINGS, restrictRoots: true, roots: [workspace], fileContents: true, contentExtensions: ['md', 'ts'],
})
const contentDb = openIndex(join(temp, 'contents.sqlite'))
const contentIndex = new SessionTextIndex(contentDb, {
  readSession: async () => undefined, readTitleSnapshots: async () => [],
}, { list: async () => [] }, undefined, contentOptions, () => [])
await contentIndex.sync()

const bodyHit = await contentIndex.searchContents('定时任务', 5, workspace)
check('opted-in content is searchable', bodyHit[0]?.path === 'notes.md', JSON.stringify(bodyHit))
check('content hit carries an excerpt', bodyHit[0]?.snippet.includes('定时任务'), bodyHit[0]?.snippet)
check('unticked extensions are not read', (await contentIndex.searchContents('zzuntickedtoken', 5, workspace)).length === 0)
check('generated content is skipped', (await contentIndex.searchContents('generated', 5, workspace)).length === 0)
check('content search is scoped', (await contentIndex.searchContents('定时任务', 5, join(workspace, 'src'))).length === 0)
check('names still work beside contents', (await contentIndex.searchFiles('notes', 5, workspace))[0]?.path === 'notes.md')
check('counts report both indexes', (() => {
  const counts = contentIndex.counts()
  return counts.fileNames > 0 && counts.fileContents > 0
})(), JSON.stringify(contentIndex.counts()))

unlinkSync(join(workspace, 'notes.md'))
await contentIndex.syncContents()
check('removed file leaves the content index', (await contentIndex.searchContents('定时任务', 5, workspace)).length === 0)
check('dropping the content index clears it', contentIndex.dropContentIndex() === true
  && contentIndex.counts().fileContents === 0)
contentIndex.dispose()

const offIndex = new SessionTextIndex(openIndex(join(temp, 'off.sqlite')), {
  readSession: async () => undefined, readTitleSnapshots: async () => [],
}, { list: async () => [] }, undefined, resolveOptions({ ...DEFAULT_SETTINGS, restrictRoots: true, roots: [workspace] }), () => [])
check('content search is off by default', (await offIndex.searchContents('定时任务', 5, workspace)).length === 0)
offIndex.dispose()

// ── session directory resolution ────────────────────────────────────────────
const fakeSession = { header: { cwd: '/header/dir' } }
const ctxWith = services => ({ get: name => services[name] })
check('working directory wins', sessionCwd(ctxWith({
  sessions: { get: () => fakeSession },
  workingDirectory: { get: () => '/effective/dir' },
}), 's1') === '/effective/dir')
check('header cwd is the fallback', sessionCwd(ctxWith({ sessions: { get: () => fakeSession } }), 's1') === '/header/dir')
check('unknown session resolves to nothing', sessionCwd(ctxWith({ sessions: { get: () => undefined } }), 's1') === '')
check('no session id resolves to nothing', sessionCwd(ctxWith({}), '') === '')
check('a throwing service resolves to nothing', sessionCwd({ get: () => { throw new Error('boom') } }, 's1') === '')

// ── real session log ────────────────────────────────────────────────────────
const realLog = process.env.SCS_REAL_LOG
if (realLog !== undefined) {
  const raw = await new Promise((resolve, reject) => {
    execFile('zstd', ['-dc', realLog], { maxBuffer: 1024 * 1024 * 256, encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(stdout))
  })
  const realEvents = raw.split('\n').filter(line => line !== '').map(line => JSON.parse(line))
  const realDocuments = extractDocuments(realEvents)
  check('real log yields documents', realDocuments.length > 0, String(realDocuments.length))
  check('real log documents carry text', realDocuments.every(document => document.text.trim() !== ''))
}

rmSync(temp, { recursive: true, force: true })
rmSync(workspace, { recursive: true, force: true })

if (failures.length > 0) {
  console.error(`FAILED ${failures.length}/${checks}`)
  for (const failure of failures) console.error(`  ✗ ${failure}`)
  process.exitCode = 1
} else {
  console.log(`ok — ${checks} checks passed`)
}
