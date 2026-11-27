/**
 * Smoke test for the Client half without a browser: a fake module loader, a
 * fake `ctx`, and a fake `fetch` exercise the `@` source end to end.
 *
 * It exists because the Host side is well covered while the menu wiring is
 * not; a missing parameter in the client used to fail silently (the menu just
 * showed nothing) and only surfaced in the page console.
 *
 * Run with: node test/client.mjs
 */
import assert from 'node:assert/strict'

const failures = []
let checks = 0

/**
 * Record one assertion.
 * @param label - check name.
 * @param run - assertion body.
 */
async function check(label, run) {
  checks++
  try {
    await run()
  } catch (error) {
    failures.push(`${label} — ${error.message}`)
  }
}

// ── fake browser plumbing ──────────────────────────────────────────────────
let loaded

globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      // The panel is only constructed here, never rendered, so a React stub
      // with the hooks it borrows is enough.
      const reactStub = {
        createElement: () => null,
        useState: () => [undefined, () => {}],
        useEffect: () => {},
        useMemo: () => [],
        useCallback: (fn) => fn,
      }
      loaded = { id, module: factory(() => reactStub) }
    },
  },
}

const requested = []
const now = Date.now()
globalThis.fetch = async (url) => {
  requested.push(String(url))
  return {
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      items: [{ id: 's-old', title: '旧会话标题', snippet: '…定时任务…', time: now - 90_000, kind: 'session' }],
      files: [{ kind: 'file', path: 'src/a.ts' }, { kind: 'file', path: 'a b/c.ts' }],
    }),
  }
}

await import('../client.js')

const sources = []
const sections = []
const ctx = {
  slots: {
    inject: (key, callback) => { callback(); return () => {} },
    register: (options, component) => { sections.push({ key: options.name, ...options, component }); return () => {} },
  },
  effect: (run) => {
    run()
    return () => {}
  },
  locale: {
    register: () => () => {},
    bind: () => (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`),
  },
  get(name) {
    if (name === 'inputTriggers') {
      return { registerSource: (source) => { sources.push(source); return () => {} } }
    }
    return undefined
  },
}

await check('client module registers under its package id', async () => {
  assert.equal(loaded.id, 'dsh-session-content-search')
  assert.deepEqual(loaded.module.inject, ['inputTriggers', 'locale', 'slots'])
})

loaded.module.apply(ctx)

await check('a settings section and its nav glyph are registered', async () => {
  assert.equal(sections.length, 2, JSON.stringify(sections.map(section => section.key)))
  const section = sections.find(entry => entry.key === 'settings.section')
  const glyph = sections.find(entry => entry.key === 'settings.section.icon')
  assert.equal(section.id, 'session-content-search')
  assert.equal(glyph.id, 'session-content-search')
  assert.equal(typeof glyph.component, 'function')
  assert.equal(typeof glyph.label, 'undefined', 'the shell does not display an icon label')
})

await check('one @ source is registered', async () => {
  assert.equal(sources.length, 1)
  assert.equal(sources[0].trigger, '@')
  assert.equal(sources[0].name, 'content')
})

const source = sources[0]
const signal = new AbortController().signal
let items

await check('candidates resolve without throwing', async () => {
  items = await source.candidates({ sessionId: 's1' }, { query: 'decoy', signal, quoted: false })
  assert.ok(Array.isArray(items), 'candidates must return an array')
})

await check('request carries the query and the excluded session', async () => {
  const url = new URL(requested.at(-1), 'http://localhost')
  assert.equal(url.searchParams.get('q'), 'decoy')
  assert.equal(url.searchParams.get('exclude'), 's1')
  // The Host resolves the session directory itself.
  assert.equal(url.searchParams.get('cwd'), null)
})

await check('session and file rows are both projected', async () => {
  assert.equal(items.length, 3, JSON.stringify(items))
  assert.equal(items[0].name, '旧会话标题')
  assert.equal(items[1].name, 'a.ts')
  assert.equal(items[2].name, 'c.ts')
})

await check('file rows carry a mention the grammar accepts', async () => {
  assert.equal(JSON.parse(items[1].value).mention, '@src/a.ts')
  assert.equal(JSON.parse(items[2].value).mention, '@"a b/c.ts"')
  assert.equal(items[2].description.startsWith('a b · ') || items[2].description === 'a b', true, items[2].description)
})

await check('picking a file inserts a file reference', async () => {
  const outcome = source.onPick({ candidate: items[1], session: { sessionId: 's1' }, position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 4, draftRev: 1 } })
  assert.equal(outcome.insert.source, 'reference')
  assert.equal(outcome.insert.appearance, 'file')
  assert.equal(outcome.insert.ref, '@src/a.ts')
})

await check('picking a session inserts a session reference', async () => {
  const outcome = source.onPick({ candidate: items[0], session: { sessionId: 's1' }, position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 4, draftRev: 1 } })
  assert.equal(outcome.insert.appearance, 'session')
  assert.match(outcome.insert.ref, /^@\[旧会话标题\]\(dsh-session:/u)
})

await check('the mention decodes back to its session id', async () => {
  const mention = JSON.parse(items[0].value).mention
  const payload = /\(dsh-session:([^)]+)\)/u.exec(mention)[1]
  assert.equal(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), 's-old')
})

await check('short queries never reach the Host', async () => {
  const before = requested.length
  const short = await source.candidates({ sessionId: 's1' }, { query: 'a', signal, quoted: false })
  assert.deepEqual(short, [])
  assert.equal(requested.length, before)
})

await check('a drilled directory listing is left to the shipped source', async () => {
  const before = requested.length
  const drilled = await source.candidates({ sessionId: 's1' }, { query: 'docs', signal, quoted: false, drilled: true })
  assert.deepEqual(drilled, [])
  assert.equal(requested.length, before)
})

await check('a trailing slash means directory browsing', async () => {
  const before = requested.length
  const browsing = await source.candidates({ sessionId: 's1' }, { query: 'src/', signal, quoted: false, drilled: false })
  assert.deepEqual(browsing, [])
  assert.equal(requested.length, before)
})

await check('a quoted file token is left to the shipped source', async () => {
  const before = requested.length
  const quoted = await source.candidates({ sessionId: 's1' }, { query: 'src/', signal, quoted: true })
  assert.deepEqual(quoted, [])
  assert.equal(requested.length, before)
})

if (failures.length > 0) {
  console.error(`FAILED ${failures.length}/${checks}`)
  for (const failure of failures) console.error(`  ✗ ${failure}`)
  process.exitCode = 1
} else {
  console.log(`ok — ${checks} client checks passed`)
}
