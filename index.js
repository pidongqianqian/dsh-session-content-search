/**
 * dsh-session-content-search — Host half.
 *
 * The DSH session index (`@deepseek-ai/dsh-session-query-sqlite`) ships
 * disabled and, when enabled, tokenizes with SQLite's `unicode61`, which reads
 * a whole run of Chinese as one token — so a phrase from the middle of a
 * sentence never matches. This plugin therefore keeps its own small index:
 *
 * - It reads every stored session through the supported read API
 *   (`ctx.sessionQuery.readSession`) and keeps only what a person typed and
 *   what the model answered — never tool arguments or tool output.
 * - It segments each text into ASCII words and CJK character bigrams, and
 *   stores the result in a contentless FTS5 table. A two-character Chinese
 *   query is one bigram; a longer one is an AND of bigrams.
 * - Indexing is incremental: a session is re-read only when its persistence
 *   revision changes. The first build walks the whole corpus once, in the
 *   background, and the result is durable.
 *
 * The session log stays the single source of truth: this database is a
 * derived cache that can be deleted at any time.
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { readFileSync } from 'node:fs'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Services every activation needs: the HTTP carrier and the session read APIs. */
export const inject = ['webServer', 'sessionQuery', 'sessionPersistence']

/**
 * Extensions indexed when file-content search is switched on: text and source
 * formats where a phrase in the body is worth finding. Office and PDF
 * containers are deliberately absent — their text lives inside a zip and
 * would need a format parser.
 */
export const DEFAULT_CONTENT_EXTENSIONS = [
  'md', 'markdown', 'txt', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'yaml', 'yml',
  'toml', 'ini', 'cfg', 'conf', 'env', 'properties',
  'py', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'cs', 'swift', 'lua', 'rb', 'php', 'vue',
  'c', 'h', 'cc', 'cpp', 'hpp',
  'sh', 'bash', 'zsh', 'bat', 'ps1',
  'sql', 'xml', 'html', 'css', 'scss', 'gradle',
]

/**
 * Directory names never walked: dependencies, build output, caches, runtime
 * data, and framework source that ships inside a project. Matching is
 * case-insensitive, and every entry is a chip on the settings page, so the
 * user can untick one or add their own.
 */
const DEFAULT_IGNORED_DIRECTORIES = [
  // Installed dependencies and vendored third-party trees.
  'node_modules', 'bower_components', 'jspm_packages', 'web_modules', 'vendor', 'vendors',
  'third_party', 'third-party', 'thirdparty', '3rdparty', 'external', 'extern', 'externals',
  'deps', 'site-packages', '__pypackages__', 'pods', 'carthage',
  // Build, release, and generated output.
  'dist', 'build', 'out', 'output', 'obj', 'objects', 'binaries', 'intermediate', 'saved',
  'deriveddatacache', 'cmakefiles', 'target', 'coverage', 'artifacts',
  // Caches, temp state, uploaded media, and other data written at run time.
  'cache', 'caches', 'tmp', 'temp', 'logs', 'runtime',
  // Framework/SDK source trees that ship inside a project.
  'library', 'thinkphp',
  // Tooling metadata that is not source.
  'usersettings', '__macosx', 'deriveddata',
]

/** Files that carry no name worth finding: OS junk and Office lock files. */
const SKIPPED_FILE_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '.localized'])

/** Settings used before the user changes anything. */
export const DEFAULT_SETTINGS = Object.freeze({
  /** Search earlier sessions by their message text. */
  sessions: true,
  /** Find workspace files by name. */
  fileNames: true,
  /** Also search file contents. Off by default: it reads every matched file once. */
  fileContents: false,
  /** Extensions that carry text worth searching, when file-content search is on. */
  contentExtensions: [...DEFAULT_CONTENT_EXTENSIONS],
  /** Directory names skipped while walking: dependencies, build output, caches, runtime state. */
  skipDirectories: [...DEFAULT_IGNORED_DIRECTORIES],
  /** When true, only `roots` are walked instead of every registered workspace. */
  restrictRoots: false,
  /** Directories to walk when `restrictRoots` is on. */
  roots: [],
})

/** Route namespace owned by this plugin; exact paths never shadow the `/api` bridge. */
const API = '/dsh-session-content-search/api'
/**
 * Derived-index schema version; a mismatch rebuilds the database. Adding tables
 * is backward compatible, so file tables joined without a bump — only a change
 * that invalidates stored rows needs one.
 */
const SCHEMA_VERSION = 3
/** Result rows returned when the caller names no limit. */
const DEFAULT_LIMIT = 8
/** Hard ceiling on one result page. */
const MAX_LIMIT = 20
/** Longest accepted query, in UTF-16 code units. */
const MAX_QUERY_CHARS = 200
/** Longest single message kept for matching; pasted files must not dominate the index. */
const MAX_DOC_CHARS = 8000
/** Candidate documents pulled back per search before grouping by session. */
const SEARCH_DOC_LIMIT = 240
/** Delay before the first index pass so activation never competes with startup. */
const WARMUP_DELAY_MS = 6000
/** A search older than this starts a background refresh that later searches see. */
const STALE_MS = 30_000
/** Progress line cadence during a long first build. */
const PROGRESS_EVERY = 25
/** Sessions per title lookup batch. */
const TITLE_BATCH = 64
/** A file-name pass older than this may run again when a search arrives. */
const FILE_STALE_MS = 5 * 60_000
/** A file-content pass is heavier than a name pass, so it refreshes less often. */
const CONTENT_STALE_MS = 10 * 60_000
const CJK_PATTERN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u
const WORD_CHARACTER = /[\p{L}\p{N}_]/u

/**
 * Resolve the derived-index path.
 * @returns absolute path under the DSH home.
 */
function indexPath() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'storages', 'session-content-search', 'index.sqlite')
}

/**
 * Path of the user-editable settings document, beside the derived index.
 * @returns absolute path.
 */
export function settingsPath() {
  return join(dirname(indexPath()), 'settings.json')
}

/**
 * Normalize one settings object into the accepted shape.
 * @param value - parsed settings or partial patch.
 * @returns settings with every field valid.
 */
export function normalizeSettings(value) {
  const source = value !== null && typeof value === 'object' ? value : {}
  const extensions = []
  for (const raw of Array.isArray(source.contentExtensions) ? source.contentExtensions : DEFAULT_CONTENT_EXTENSIONS) {
    const extension = String(raw ?? '').trim().toLowerCase().replace(/^\.+/u, '')
    if (/^[a-z0-9][a-z0-9+#]{0,11}$/u.test(extension) && !extensions.includes(extension)) extensions.push(extension)
  }
  const roots = []
  for (const raw of Array.isArray(source.roots) ? source.roots : []) {
    const root = String(raw ?? '').trim()
    if (root.startsWith('/') && !roots.includes(root)) roots.push(root)
  }
  // An explicit list replaces the defaults, so clearing it means "skip nothing".
  const skipDirectories = []
  if (Array.isArray(source.skipDirectories)) {
    for (const raw of source.skipDirectories) {
      const name = String(raw ?? '').trim().replace(/^[./\\]+|\/+$/gu, '').toLowerCase()
      if (name !== '' && name.length <= 64 && !name.includes('/') && !skipDirectories.includes(name)) {
        skipDirectories.push(name)
      }
    }
  } else {
    skipDirectories.push(...DEFAULT_IGNORED_DIRECTORIES)
  }
  return {
    sessions: source.sessions !== false,
    fileNames: source.fileNames !== false,
    fileContents: source.fileContents === true,
    contentExtensions: extensions.length === 0 ? [...DEFAULT_CONTENT_EXTENSIONS] : extensions,
    skipDirectories,
    restrictRoots: source.restrictRoots === true && roots.length > 0,
    roots,
  }
}

/**
 * Read the settings document, falling back to defaults when absent or broken.
 * @param path - settings file path.
 * @param logger - optional Host logger.
 * @returns normalized settings.
 */
export function loadSettings(path = settingsPath(), logger) {
  try {
    return normalizeSettings(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    if (error?.code !== 'ENOENT') logger?.warn?.('session-content-search: settings unreadable, using defaults', error)
    return normalizeSettings({})
  }
}

/**
 * Persist one settings document.
 * @param settings - normalized settings.
 * @param path - settings file path.
 */
export function saveSettings(settings, path = settingsPath()) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
}

/**
 * Segment text into searchable tokens.
 *
 * ASCII words stay whole; every run of CJK characters becomes overlapping
 * character bigrams, so an unspaced phrase is findable by any two adjacent
 * characters of it.
 * @param text - message text.
 * @returns space-joined token string.
 */
export function segment(text) {
  const lower = String(text ?? '').toLowerCase()
  const tokens = []
  let index = 0
  while (index < lower.length) {
    const character = lower[index]
    if (CJK_PATTERN.test(character)) {
      let end = index
      while (end < lower.length && CJK_PATTERN.test(lower[end])) end++
      const run = lower.slice(index, end)
      if (run.length === 1) tokens.push(run)
      else for (let at = 0; at + 1 < run.length; at++) tokens.push(run.slice(at, at + 2))
      index = end
      continue
    }
    if (WORD_CHARACTER.test(character)) {
      let end = index
      while (end < lower.length && WORD_CHARACTER.test(lower[end]) && !CJK_PATTERN.test(lower[end])) end++
      tokens.push(lower.slice(index, end))
      index = end
      continue
    }
    index++
  }
  return tokens.join(' ')
}

/**
 * Build the FTS5 MATCH expression for one query.
 * @param query - caller query.
 * @returns the expression, or null when nothing searchable remains.
 */
export function matchExpression(query) {
  const tokens = segment(query).split(' ').filter(token => token !== '')
  if (tokens.length === 0) return null
  return tokens.map((token, index) => {
    const last = index === tokens.length - 1
    // Trailing Latin word prefix-matches, so a half-typed word still lands.
    if (last && token.length >= 2 && !CJK_PATTERN.test(token[0])) return `"${token}"*`
    return `"${token}"`
  }).join(' ')
}

/**
 * Pull a readable excerpt around the first match.
 * @param text - document text.
 * @param query - caller query.
 * @param headFallback - fall back to the file head when nothing matches; a
 *   file hit can also come from its path alone, where the head says nothing.
 * @returns single-line excerpt, possibly empty.
 */
export function snippetOf(text, query, headFallback = true) {
  const lower = text.toLowerCase()
  let needle = query.toLowerCase()
  let at = lower.indexOf(needle)
  if (at < 0) {
    needle = segment(query).split(' ')[0] ?? ''
    at = needle === '' ? -1 : lower.indexOf(needle)
  }
  if (at < 0) return headFallback ? text.slice(0, 120).replace(/\s+/gu, ' ').trim() : ''
  const start = Math.max(0, at - 24)
  const end = Math.min(text.length, at + needle.length + 60)
  const body = text.slice(start, end).replace(/\s+/gu, ' ').trim()
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
}

/**
 * Text blocks of one message payload, tolerating both stored shapes
 * (`data.content` and `data.message.content`).
 * @param data - event payload.
 * @returns joined text, empty when the payload carries none.
 */
function messageText(data) {
  const blocks = data?.content ?? data?.message?.content ?? []
  return blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * Whether a user message came from a person rather than from the Harness.
 *
 * Runtime context, skill catalogs, approval notices, and subagent deliveries
 * are all stored as the `user` role; only `kind: 'user'` is a person typing.
 * @param event - `user/message` session event.
 * @returns whether it is worth indexing.
 */
function isHumanMessage(event) {
  const kind = event.data?.source?.kind ?? event.data?.message?.source?.kind
  return kind === undefined || kind === 'user'
}

/**
 * Extract the conversational text of one session log.
 * @param events - validated session events.
 * @returns documents in log order.
 */
export function extractDocuments(events) {
  const documents = []
  for (const event of events) {
    if (event.type === 'user/message') {
      if (!isHumanMessage(event)) continue
      const text = messageText(event.data)
      if (text.trim() === '') continue
      documents.push({ seq: event.seq, time: event.time, role: 'user', text: text.slice(0, MAX_DOC_CHARS) })
      continue
    }
    if (event.type === 'assistant/message') {
      const text = messageText(event.data)
      if (text.trim() === '') continue
      documents.push({ seq: event.seq, time: event.time, role: 'assistant', text: text.slice(0, MAX_DOC_CHARS) })
    }
  }
  return documents
}

/**
 * Normalize the plugin configuration into the values the index uses.
 * @param config - validated plugin config.
 * @returns resolved options.
 */
export function resolveOptions(settings) {
  const normalized = normalizeSettings(settings)
  return {
    sessions: normalized.sessions,
    fileNames: normalized.fileNames,
    fileContents: normalized.fileContents,
    contentExtensions: new Set(normalized.contentExtensions),
    roots: normalized.restrictRoots ? normalized.roots : [],
    ignore: new Set(normalized.skipDirectories),
    maxFiles: 100000,
    maxContentBytes: 131072,
  }
}

/**
 * Lower-cased extension of a path, without the dot.
 * @param path - absolute file path.
 * @returns the extension, or an empty string when there is none.
 */
export function extensionOf(path) {
  const slash = path.lastIndexOf('/')
  const dot = path.lastIndexOf('.')
  if (dot <= slash + 1) return ''
  return path.slice(dot + 1).toLowerCase()
}

/**
 * Whether a buffer looks like binary content.
 * @param buffer - first bytes of the file.
 * @returns whether a NUL byte appears in the sample window.
 */
export function looksBinary(buffer) {
  return buffer.subarray(0, 8192).includes(0)
}

/** Headers that machine-written files declare about themselves. */
const GENERATED_MARKER = /(?:@generated|do not edit|automatically generated|auto-generated|this file was generated)/iu

/**
 * Whether a file's text looks machine generated.
 *
 * Two signals: a declared marker in the head, and a first 4 KB with no line
 * break at all — the shape of minified or emitted output.
 * @param text - decoded file text.
 * @returns whether to skip it.
 */
export function looksGenerated(text) {
  const head = text.slice(0, 4096)
  if (GENERATED_MARKER.test(head)) return true
  return !head.includes('\n') && text.length >= 4096
}

/**
 * Walk one directory tree, collecting file paths.
 *
 * Nothing is opened: this is a readdir walk, so a pass costs directory reads
 * only. Breadth first, so a capped walk keeps the shallow names.
 * @param root - absolute directory to walk.
 * @param options - resolved options carrying the ignore set and cap.
 * @returns collected paths and whether the cap stopped the walk early.
 */
export async function walkFiles(root, options) {
  const files = []
  const queue = [root]
  let cursor = 0
  let truncated = false
  while (cursor < queue.length) {
    const directory = queue[cursor++]
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        // Dot-directories are tool and VCS state (`.git`, `.venv`, `.cache`,
        // `.next`); none of them belongs in a name index.
        if (!entry.name.startsWith('.') && !options.ignore.has(entry.name.toLowerCase())) queue.push(path)
        continue
      }
      if (!entry.isFile()) continue
      // `~$name.docx` is the lock file Word leaves beside an open document;
      // the rest is OS bookkeeping nobody searches for.
      if (entry.name.startsWith('~$') || SKIPPED_FILE_NAMES.has(entry.name.toLowerCase())) continue
      if (files.length >= options.maxFiles) {
        truncated = true
        break
      }
      files.push(path)
    }
    if (truncated) break
  }
  return { files, truncated }
}

/** Durable derived index over conversational session text. */
export class SessionTextIndex {
  /** @type {DatabaseSync} */
  #db
  #query
  #persistence
  #logger
  #syncing = false
  #syncAgain = false
  #lastSyncEnd = 0
  #timer
  #failed = new Set()
  #options
  #workspaceRoots
  #fileSyncing = false
  #lastFileSync = 0
  #contentSyncing = false
  #lastContentSync = 0

  /**
   * @param db - opened database with the schema applied.
   * @param query - Host session query service.
   * @param persistence - Host session persistence service.
   * @param logger - optional Host logger.
   * @param options - resolved plugin options.
   * @param workspaceRoots - returns the roots to index when none are configured.
   */
  constructor(db, query, persistence, logger, options = resolveOptions({}), workspaceRoots = () => []) {
    this.#db = db
    this.#query = query
    this.#persistence = persistence
    this.#logger = logger
    this.#options = options
    this.#workspaceRoots = workspaceRoots
  }

  /** Stop scheduled work and close the database handle. */
  dispose() {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
    try {
      this.#db.close()
    } catch {
      // A closed handle is already the requested state.
    }
  }

  /**
   * Schedule one synchronization pass.
   * @param delayMs - delay before the pass starts.
   */
  schedule(delayMs) {
    if (this.#timer !== undefined) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.sync()
    }, delayMs)
    this.#timer.unref?.()
  }

  /** Run one incremental pass over the stored corpus. */
  async sync() {
    if (this.#syncing) {
      this.#syncAgain = true
      return
    }
    this.#syncing = true
    let indexed = 0
    let skipped = 0
    try {
      const snapshots = await this.#persistence.list()
      const known = this.#knownRevisions()
      const changed = snapshots.filter((snapshot) => {
        const revision = String(snapshot.revision ?? '')
        return known.get(String(snapshot.header.id)) !== revision
      })
      // Smallest first: the index becomes useful across most sessions early,
      // and the few multi-megabyte replays land once the corpus is already usable.
      changed.sort((left, right) => (left.sizeBytes ?? 0) - (right.sizeBytes ?? 0))
      skipped = snapshots.length - changed.length
      const titles = await this.#titles(changed.map(snapshot => snapshot.header.id))
      for (const [position, snapshot] of changed.entries()) {
        try {
          const log = await this.#query.readSession(snapshot.header.id)
          this.#store(snapshot, log, titles.get(String(snapshot.header.id)))
          indexed++
        } catch (error) {
          // A session that cannot be read keeps its old rows; the next pass retries,
          // but one diagnosis per session per process is enough.
          const id = String(snapshot.header.id)
          if (!this.#failed.has(id)) {
            this.#failed.add(id)
            this.#logger?.warn?.(`session-content-search: could not index ${id}`, error)
          }
        }
        // Yield between sessions: a first pass over a large corpus must not
        // starve the turn loop, the UI bridge, or a search request.
        await new Promise(resolve => setImmediate(resolve))
        if ((position + 1) % PROGRESS_EVERY === 0) {
          this.#logger?.info?.(`session-content-search: indexed ${position + 1}/${changed.length} sessions`)
        }
      }
    } catch (error) {
      this.#logger?.warn?.('session-content-search: index pass failed', error)
    } finally {
      this.#syncing = false
      this.#lastSyncEnd = Date.now()
    }
    if (indexed > 0) {
      this.#logger?.info?.(`session-content-search: indexing pass done (${indexed} updated, ${skipped} unchanged)`)
    }
    if (this.#options.fileNames && this.#filesDue()) await this.syncFiles()
    if (this.#options.fileContents && this.#contentDue()) await this.syncContents()
    if (this.#syncAgain) {
      this.#syncAgain = false
      this.schedule(0)
    }
  }

  /**
   * Directories indexed when the user configured none: every registered
   * workspace plus every directory a stored session was created in. The
   * session corpus alone is enough, so a missing workspace registry cannot
   * leave file search with nothing to do.
   * @returns absolute directories.
   */
  async #defaultRoots() {
    const roots = new Set()
    try {
      const listed = await Promise.resolve(this.#workspaceRoots())
      for (const path of listed ?? []) {
        const trimmed = String(path ?? '').trim()
        if (trimmed !== '') roots.add(trimmed)
      }
    } catch {
      // A registry that is absent or not ready leaves the session directories.
    }
    try {
      for (const snapshot of await this.#persistence.list()) {
        const cwd = snapshot.header.cwd
        if (typeof cwd === 'string' && cwd !== '') roots.add(cwd)
      }
    } catch {
      // Metadata is best effort; whatever was collected still gets indexed.
    }
    return [...roots]
  }

  /**
   * Whether the file-name index is allowed to refresh now.
   * @returns whether a pass is due.
   */
  #filesDue() {
    return !this.#fileSyncing && Date.now() - this.#lastFileSync > FILE_STALE_MS
  }

  /**
   * Whether the file-content index is allowed to refresh now.
   * @returns whether a pass is due.
   */
  #contentDue() {
    return !this.#contentSyncing && Date.now() - this.#lastContentSync > CONTENT_STALE_MS
  }

  /** Run one incremental pass over the configured workspace files. */
  async syncFiles() {
    if (!this.#options.fileNames || this.#fileSyncing) return
    this.#fileSyncing = true
    const started = Date.now()
    let indexed = 0
    let unchanged = 0
    try {
      const roots = this.#options.roots.length > 0 ? this.#options.roots : await this.#defaultRoots()
      if (roots.length === 0) {
        this.#logger?.warn?.('session-content-search: no directory to index for file search; set `roots` in the plugin config')
        return
      }
      this.#logger?.info?.(`session-content-search: file pass over ${roots.length} root(s) started`)
      const known = this.#knownPaths()
      const seen = new Set()
      const added = []
      const completeRoots = []
      for (const root of roots) {
        const walked = await walkFiles(root, this.#options)
        // Only a root whose walk finished may have rows pruned from it.
        if (!walked.truncated) completeRoots.push(root)
        for (const path of walked.files) {
          seen.add(path)
          if (known.has(path)) {
            unchanged++
            continue
          }
          added.push(path)
        }
        await new Promise(resolve => setImmediate(resolve))
      }
      this.#storePaths(added)
      indexed = added.length
      const pruned = this.#pruneFiles(seen, completeRoots)
      const capped = completeRoots.length < roots.length ? ', some roots capped' : ''
      this.#logger?.info?.(
        `session-content-search: name pass done (${indexed} added, ${unchanged} unchanged, `
        + `${pruned} removed${capped}) in ${Math.round((Date.now() - started) / 1000)}s`,
      )
    } catch (error) {
      this.#logger?.warn?.('session-content-search: file pass failed', error)
    } finally {
      this.#fileSyncing = false
      this.#lastFileSync = Date.now()
    }
  }

  /**
   * Every path already indexed.
   * @returns the set of absolute paths.
   */
  #knownPaths() {
    const known = new Set()
    for (const row of this.#db.prepare('SELECT path FROM files').all()) known.add(String(row.path))
    return known
  }

  /**
   * Store new paths and their name tokens in one transaction.
   *
   * Only the path is stored. File contents are never read, opened, or
   * indexed — the point of this index is finding a file by its name.
   * @param paths - absolute paths not indexed yet.
   */
  #storePaths(paths) {
    if (paths.length === 0) return
    this.#db.exec('BEGIN')
    try {
      const insertPath = this.#db.prepare('INSERT INTO files(path) VALUES (?)')
      const insertTokens = this.#db.prepare('INSERT INTO files_fts(rowid, tokens) VALUES (?, ?)')
      for (const path of paths) {
        const inserted = insertPath.run(path)
        insertTokens.run(inserted.lastInsertRowid, segment(path))
      }
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Drop rows for files that no longer exist, inside roots whose walk finished.
   * @param seen - every path the walk produced.
   * @param completeRoots - roots whose walk was not capped.
   * @returns number of rows removed.
   */
  #pruneFiles(seen, completeRoots) {
    let removed = 0
    if (completeRoots.length === 0) return removed
    this.#db.exec('BEGIN')
    try {
      for (const row of this.#db.prepare('SELECT rowid, path FROM files').all()) {
        const path = String(row.path)
        if (seen.has(path)) continue
        if (!completeRoots.some(root => path.startsWith(`${root}/`))) continue
        this.#db.prepare('DELETE FROM files_fts WHERE rowid = ?').run(row.rowid)
        this.#db.prepare('DELETE FROM files WHERE rowid = ?').run(row.rowid)
        removed++
      }
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
    return removed
  }

  /**
   * Search indexed file contents, preferring files under the current session's directory.
   * @param query - caller query.
   * @param limit - maximum files.
   * @param cwd - current session directory; only files under it are offered, because
   *   the inserted mention resolves against it.
   * @returns file hit rows.
   */
  async searchFiles(query, limit, cwd) {
    // Without a session directory the relative mention cannot be built, and an
    // absolute path would not resolve on submit.
    if (!this.#options.fileNames || cwd === '') return []
    const expression = matchExpression(query)
    if (expression === null) return []
    const rows = this.#db.prepare(`
      SELECT f.path AS path, bm25(files_fts) AS score
      FROM files_fts
      JOIN files f ON f.rowid = files_fts.rowid
      WHERE files_fts MATCH ?
      ORDER BY score
      LIMIT ?
    `).all(expression, limit * 8)
    const hits = []
    const prefix = `${cwd}/`
    for (const row of rows) {
      const path = String(row.path)
      if (!path.startsWith(prefix)) continue
      hits.push({ kind: 'file', path: path.slice(prefix.length) })
      if (hits.length >= limit) break
    }
    return hits
  }

  /**
   * Run one incremental pass over the configured file contents.
   *
   * Only extensions the user ticked are read; everything else is walked past
   * by name, so a ticked-down list costs no file reads at all.
   */
  async syncContents() {
    if (!this.#options.fileContents || this.#contentSyncing) return
    this.#contentSyncing = true
    const started = Date.now()
    let indexed = 0
    let unchanged = 0
    let skipped = 0
    try {
      this.#ensureContentTables()
      const roots = this.#options.roots.length > 0 ? this.#options.roots : await this.#defaultRoots()
      if (roots.length === 0) return
      this.#logger?.info?.(`session-content-search: content pass over ${roots.length} root(s) started`)
      const known = this.#knownContents()
      const seen = new Set()
      const candidates = []
      const completeRoots = []
      for (const root of roots) {
        const walked = await walkFiles(root, this.#options)
        if (!walked.truncated) completeRoots.push(root)
        for (const path of walked.files) {
          seen.add(path)
          if (!this.#options.contentExtensions.has(extensionOf(path))) continue
          const info = await stat(path).catch(() => undefined)
          if (info === undefined || info.size > this.#options.maxContentBytes) {
            skipped++
            continue
          }
          const previous = known.get(path)
          if (previous !== undefined && previous.mtime === info.mtimeMs && previous.size === info.size) {
            unchanged++
            continue
          }
          candidates.push({ path, mtime: info.mtimeMs, size: info.size })
        }
        await new Promise(resolve => setImmediate(resolve))
      }
      for (const [position, candidate] of candidates.entries()) {
        const buffer = await readFile(candidate.path).catch(() => undefined)
        if (buffer === undefined || looksBinary(buffer)) {
          skipped++
        } else {
          const text = buffer.toString('utf8')
          if (looksGenerated(text)) skipped++
          else {
            this.#storeContent(candidate, text)
            indexed++
          }
        }
        if ((position + 1) % 20 === 0) await new Promise(resolve => setImmediate(resolve))
        if ((position + 1) % 200 === 0) {
          this.#logger?.info?.(`session-content-search: indexed ${position + 1}/${candidates.length} file contents`)
        }
      }
      const pruned = this.#pruneContents(seen, completeRoots)
      const capped = completeRoots.length < roots.length ? ', some roots capped' : ''
      this.#logger?.info?.(
        `session-content-search: content pass done (${indexed} indexed, ${unchanged} unchanged, `
        + `${skipped} skipped, ${pruned} removed${capped}) in ${Math.round((Date.now() - started) / 1000)}s`,
      )
    } catch (error) {
      this.#logger?.warn?.('session-content-search: content pass failed', error)
    } finally {
      this.#contentSyncing = false
      this.#lastContentSync = Date.now()
    }
  }

  /** Create the content tables on first use; they are dropped when the feature is switched off. */
  #ensureContentTables() {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS content_docs (
        rowid INTEGER PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        mtime REAL NOT NULL,
        size INTEGER NOT NULL
      );
    `)
    const existing = this.#db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'content_fts'").get()
    if (existing === undefined) {
      this.#db.exec("CREATE VIRTUAL TABLE content_fts USING fts5(tokens, content='', contentless_delete=1, tokenize='unicode61')")
    }
  }

  /**
   * Change signatures of the files already indexed by content.
   * @returns path to `{ mtime, size }`.
   */
  #knownContents() {
    const known = new Map()
    try {
      for (const row of this.#db.prepare('SELECT path, mtime, size FROM content_docs').all()) {
        known.set(String(row.path), { mtime: Number(row.mtime), size: Number(row.size) })
      }
    } catch {
      // The tables do not exist yet: nothing is indexed.
    }
    return known
  }

  /**
   * Store one file's content tokens. Only the change signature and the token
   * index are kept; excerpts are read from the file on demand.
   * @param candidate - path plus its change signature.
   * @param text - decoded file text.
   */
  #storeContent(candidate, text) {
    this.#db.exec('BEGIN')
    try {
      const existing = this.#db.prepare('SELECT rowid FROM content_docs WHERE path = ?').get(candidate.path)
      if (existing !== undefined) {
        this.#db.prepare('DELETE FROM content_fts WHERE rowid = ?').run(existing.rowid)
        this.#db.prepare('DELETE FROM content_docs WHERE rowid = ?').run(existing.rowid)
      }
      const inserted = this.#db
        .prepare('INSERT INTO content_docs(path, mtime, size) VALUES (?, ?, ?)')
        .run(candidate.path, candidate.mtime, candidate.size)
      this.#db
        .prepare('INSERT INTO content_fts(rowid, tokens) VALUES (?, ?)')
        .run(inserted.lastInsertRowid, segment(`${candidate.path}\n${text}`))
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Drop content rows for files that no longer exist, inside roots whose walk
   * finished.
   * @param seen - every path the walk produced.
   * @param completeRoots - roots whose walk was not capped.
   * @returns number of rows removed.
   */
  #pruneContents(seen, completeRoots) {
    let removed = 0
    if (completeRoots.length === 0) return removed
    try {
      this.#db.exec('BEGIN')
      for (const row of this.#db.prepare('SELECT rowid, path FROM content_docs').all()) {
        const path = String(row.path)
        if (seen.has(path)) continue
        if (!completeRoots.some(root => path.startsWith(`${root}/`))) continue
        this.#db.prepare('DELETE FROM content_fts WHERE rowid = ?').run(row.rowid)
        this.#db.prepare('DELETE FROM content_docs WHERE rowid = ?').run(row.rowid)
        removed++
      }
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
    return removed
  }

  /**
   * Search indexed file contents.
   * @param query - caller query.
   * @param limit - maximum files.
   * @param cwd - session directory; only files under it are offered.
   * @returns file hit rows carrying a body excerpt.
   */
  async searchContents(query, limit, cwd) {
    if (!this.#options.fileContents || cwd === '') return []
    this.#ensureContentTables()
    const expression = matchExpression(query)
    if (expression === null) return []
    const rows = this.#db.prepare(`
      SELECT d.path AS path, bm25(content_fts) AS score
      FROM content_fts
      JOIN content_docs d ON d.rowid = content_fts.rowid
      WHERE content_fts MATCH ?
      ORDER BY score
      LIMIT ?
    `).all(expression, limit * 8)
    const hits = []
    const prefix = `${cwd}/`
    for (const row of rows) {
      const path = String(row.path)
      if (!path.startsWith(prefix)) continue
      const text = await readFile(path, 'utf8').catch(() => undefined)
      hits.push({
        kind: 'file',
        path: path.slice(prefix.length),
        snippet: text === undefined ? '' : snippetOf(text, query, false),
      })
      if (hits.length >= limit) break
    }
    return hits
  }

  /**
   * Drop the content index entirely, used when the feature is switched off.
   * @returns whether anything was dropped.
   */
  dropContentIndex() {
    const existing = this.#db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('content_docs', 'content_fts') LIMIT 1",
    ).get()
    if (existing === undefined) return false
    this.#db.exec('DROP TABLE IF EXISTS content_fts')
    this.#db.exec('DROP TABLE IF EXISTS content_docs')
    return true
  }

  /**
   * Row counts for the settings page.
   * @returns counts of sessions, file names, and file contents.
   */
  counts() {
    const count = (table) => {
      try {
        return Number(this.#db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n)
      } catch {
        return 0
      }
    }
    return { sessions: count('docs'), fileNames: count('files'), fileContents: count('content_docs') }
  }

  /**
   * Read stored revisions to detect changed sessions.
   * @returns session id to revision string.
   */
  #knownRevisions() {
    const known = new Map()
    for (const row of this.#db.prepare('SELECT session_id, revision FROM sessions').all()) {
      known.set(String(row.session_id), String(row.revision))
    }
    return known
  }

  /**
   * Read titles for a batch of sessions, tolerating per-session failures.
   * @param ids - session ids.
   * @returns session id to title.
   */
  async #titles(ids) {
    const titles = new Map()
    for (let start = 0; start < ids.length; start += TITLE_BATCH) {
      try {
        const observed = await this.#query.readTitleSnapshots(ids.slice(start, start + TITLE_BATCH))
        for (const result of observed) {
          if (result.status !== 'fulfilled') continue
          const title = result.value.title?.title
          if (typeof title === 'string' && title.trim() !== '') titles.set(String(result.sessionId), title.trim())
        }
      } catch {
        // Titles are a label, not a reason to skip the text.
      }
    }
    return titles
  }

  /**
   * Replace one session's documents and metadata.
   * @param snapshot - persistence snapshot carrying the revision.
   * @param log - validated session log.
   * @param title - folded title, when known.
   */
  #store(snapshot, log, title) {
    const id = String(snapshot.header.id)
    const documents = extractDocuments(log.events)
    const firstUserText = documents.find(document => document.role === 'user')?.text ?? ''
    const label = title ?? (firstUserText.trim() === '' ? null : firstUserText.trim().slice(0, 60))
    const updatedAt = documents.reduce((newest, document) => Math.max(newest, document.time), log.session?.createdAt ?? Date.now())

    this.#db.exec('BEGIN')
    try {
      for (const row of this.#db.prepare('SELECT rowid FROM docs WHERE session_id = ?').all(id)) {
        this.#db.prepare('DELETE FROM docs_fts WHERE rowid = ?').run(row.rowid)
      }
      this.#db.prepare('DELETE FROM docs WHERE session_id = ?').run(id)
      const insertDocument = this.#db.prepare('INSERT INTO docs(session_id, seq, time, role, text) VALUES (?, ?, ?, ?, ?)')
      const insertTokens = this.#db.prepare('INSERT INTO docs_fts(rowid, tokens) VALUES (?, ?)')
      for (const document of documents) {
        const result = insertDocument.run(id, document.seq, document.time, document.role, document.text)
        insertTokens.run(result.lastInsertRowid, segment(document.text))
      }
      this.#db.prepare(`
        INSERT INTO sessions(session_id, revision, title, cwd, created_at, updated_at, subagent, doc_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          revision = excluded.revision,
          title = excluded.title,
          cwd = excluded.cwd,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          subagent = excluded.subagent,
          doc_count = excluded.doc_count
      `).run(
        id,
        String(snapshot.revision ?? ''),
        label,
        typeof snapshot.header.cwd === 'string' ? snapshot.header.cwd : null,
        snapshot.header.createdAt ?? 0,
        updatedAt,
        snapshot.header.origin === 'subagent' ? 1 : 0,
        documents.length,
      )
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Search conversations.
   * @param query - caller query.
   * @param limit - maximum sessions.
   * @param exclude - session id to leave out (the one being written).
   * @returns hit rows.
   */
  search(query, limit, exclude) {
    const expression = matchExpression(query)
    if (expression === null) return []
    const rows = this.#db.prepare(`
      SELECT d.session_id AS session_id, d.text AS text, s.title AS title, s.cwd AS cwd,
             s.updated_at AS updated_at, s.subagent AS subagent, bm25(docs_fts) AS score
      FROM docs_fts
      JOIN docs d ON d.rowid = docs_fts.rowid
      JOIN sessions s ON s.session_id = d.session_id
      WHERE docs_fts MATCH ? AND d.session_id != ?
      ORDER BY score
      LIMIT ?
    `).all(expression, exclude, SEARCH_DOC_LIMIT)

    const hits = new Map()
    for (const row of rows) {
      const id = String(row.session_id)
      if (hits.has(id)) continue
      hits.set(id, {
        id,
        title: row.title === null ? null : String(row.title),
        snippet: snippetOf(String(row.text), query),
        cwd: row.cwd === null ? null : String(row.cwd),
        time: Number(row.updated_at ?? 0),
        kind: Number(row.subagent) === 1 ? 'subagent' : 'session',
      })
      if (hits.size >= limit) break
    }
    return [...hits.values()]
  }

  /**
   * Whether the index is older than one search-triggered refresh interval.
   * @returns whether a background refresh is due.
   */
  get stale() {
    if (this.#syncing) return false
    if (Date.now() - this.#lastSyncEnd > STALE_MS) return true
    if (this.#options.fileNames && this.#filesDue()) return true
    return this.#options.fileContents && this.#contentDue()
  }

  /** Resolved plugin options in force for this instance. */
  get options() {
    return this.#options
  }
}

/**
 * Write one JSON response.
 * @param res - Node response of a webserver route.
 * @param status - HTTP status code.
 * @param payload - JSON-serializable body.
 */
function json(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/**
 * Resolve the directory a session's `@path` mentions resolve against.
 *
 * The browser must not have to know it: a Session whose list row omits `cwd`
 * used to leave the file group silently empty.
 * @param ctx - owning Host context.
 * @param sessionId - session id, when the request names one.
 * @returns absolute directory, or an empty string when it cannot be resolved.
 */
export function sessionCwd(ctx, sessionId) {
  if (sessionId === '') return ''
  try {
    const session = ctx.get('sessions')?.get?.(sessionId)
    if (session === undefined) return ''
    const directory = ctx.get('workingDirectory')?.get?.(session)
    if (typeof directory === 'string' && directory !== '') return directory
    const header = session.header?.cwd
    return typeof header === 'string' ? header : ''
  } catch {
    return ''
  }
}

/**
 * Parse a limit parameter into the accepted range.
 * @param value - raw query parameter.
 * @returns a safe integer in `[1, MAX_LIMIT]`.
 */
function parseLimit(value) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_LIMIT
  return Math.min(parsed, MAX_LIMIT)
}

/**
 * Open the derived index, rebuilding it when its schema generation changed.
 * @param path - database path; defaults to the profile's derived-index path.
 * @param logger - optional Host logger.
 * @returns opened database.
 */
export function openIndex(path = indexPath(), logger) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  // A second Harness process on the same profile shares this cache.
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const version = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version')?.value
  if (String(version ?? '') !== String(SCHEMA_VERSION)) {
    logger?.info?.('session-content-search: rebuilding the derived index for this schema')
    db.exec('DROP TABLE IF EXISTS docs_fts')
    db.exec('DROP TABLE IF EXISTS docs')
    db.exec('DROP TABLE IF EXISTS files_fts')
    db.exec('DROP TABLE IF EXISTS files')
    db.exec('DROP TABLE IF EXISTS sessions')
    db.exec('DROP TABLE IF EXISTS meta')
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  }
  // Earlier generations stored file text and change signatures here; this
  // index is names only, so any wider layout is rebuilt away.
  const filesColumns = db.prepare('PRAGMA table_info(files)').all()
  if (filesColumns.some(column => !['path', 'rowid'].includes(String(column.name)))) {
    db.exec('DROP TABLE IF EXISTS files_fts')
    db.exec('DROP TABLE IF EXISTS files')
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      revision TEXT NOT NULL,
      title TEXT,
      cwd TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      subagent INTEGER NOT NULL DEFAULT 0,
      doc_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS docs (
      rowid INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS docs_by_session ON docs(session_id);
    CREATE TABLE IF NOT EXISTS files (
      rowid INTEGER PRIMARY KEY,
      path TEXT NOT NULL UNIQUE
    );
  `)
  for (const table of ['docs_fts', 'files_fts']) {
    const existing = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
    if (existing === undefined) {
      db.exec(`CREATE VIRTUAL TABLE ${table} USING fts5(tokens, content='', contentless_delete=1, tokenize='unicode61')`)
    }
  }
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('schema_version', String(SCHEMA_VERSION))
  return db
}

/**
 * Mount the bundle's route and start the background index.
 * @param ctx - owning Host context.
 */
/**
 * Admit one browser request through the Host's own connection gate.
 *
 * A route registered with `ctx.webServer.register()` is reachable from any
 * page on this machine unless the handler asks the Host whether the caller is
 * trusted. `ctx.connection.admit()` is the documented pattern; this check is
 * fail-closed, so a Host without the service answers 403 instead of handing
 * out session text and file paths.
 * @param ctx - owning Host context.
 * @param req - Node request.
 * @returns 0 when admitted, otherwise the HTTP status to answer.
 */
export function routeRejection(ctx, req) {
  const connection = ctx.get?.('connection')
  if (connection === undefined || typeof connection.admit !== 'function') return 403
  try {
    const admission = connection.admit({ headers: req.headers, url: req.url ?? '/' })
    if (admission !== null && typeof admission === 'object') {
      if (typeof admission.rejection === 'number') return admission.rejection
      if ('peer' in admission) return 0
    }
    return 403
  } catch {
    return 403
  }
}

/**
 * Read a bounded JSON request body.
 * @param req - Node request.
 * @returns parsed JSON value.
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('request body too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Mount the plugin: the search route, the settings route, and the background
 * index that both the settings and the search route share.
 * @param ctx - owning Host context.
 */
export function apply(ctx) {
  let noCwdWarned = false
  const registry = ctx.get('workspaceRegistry')
  const workspaceRoots = () => {
    try {
      const listed = registry?.list?.() ?? []
      // A registry that answers asynchronously still resolves to a list.
      return Promise.resolve(listed).then(workspaces => workspaces
        .map(workspace => String(workspace?.path ?? '').trim())
        .filter(path => path !== ''))
    } catch {
      return []
    }
  }

  let settings = loadSettings(settingsPath(), ctx.logger)
  let index

  /**
   * Build one index instance for the given options.
   * @param options - resolved options.
   * @returns the instance, or undefined when the database cannot be opened.
   */
  const create = (options) => {
    try {
      const next = new SessionTextIndex(
        openIndex(indexPath(), ctx.logger), ctx.sessionQuery, ctx.sessionPersistence, ctx.logger,
        options, workspaceRoots,
      )
      // A disabled feature keeps no data: the content index is a cache, and
      // leaving it behind would hold disk for something no longer searchable.
      if (!options.fileContents && next.dropContentIndex()) {
        ctx.logger?.info?.('session-content-search: dropped the content index because content search is off')
      }
      return next
    } catch (error) {
      ctx.logger?.error?.('session-content-search: the derived index could not be opened', error)
      return undefined
    }
  }

  /**
   * Apply one settings document: persist, swap the index, and let it warm up.
   * @param next - normalized settings.
   */
  const applySettings = (next) => {
    saveSettings(next)
    settings = next
    const options = resolveOptions(settings)
    const previous = index
    index = create(options)
    if (previous !== undefined) previous.dispose()
    index?.schedule(200)
  }

  index = create(resolveOptions(settings))

  const status = () => ({
    ...(index?.counts() ?? { sessions: 0, fileNames: 0, fileContents: 0 }),
    contentIndexed: index?.options.fileContents === true,
  })

  ctx.effect(() => {
    index?.schedule(WARMUP_DELAY_MS)
    return () => index?.dispose()
  }, 'session-content-search: background index')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${API}/settings`,
    handler: async (req, res) => {
      const rejection = routeRejection(ctx, req)
      if (rejection !== 0) {
        res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('Forbidden')
        return
      }
      if (req.method === 'GET') {
        json(res, 200, {
          ok: true,
          settings,
          status: status(),
          knownExtensions: DEFAULT_CONTENT_EXTENSIONS,
          knownDirectories: DEFAULT_IGNORED_DIRECTORIES,
        })
        return
      }
      if (req.method !== 'POST') {
        json(res, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      try {
        const body = await readJsonBody(req)
        applySettings(normalizeSettings(body?.settings ?? body))
        json(res, 200, { ok: true, settings, status: status() })
      } catch (error) {
        ctx.logger?.warn?.('session-content-search: settings update failed', error)
        json(res, 400, { ok: false, error: 'invalid-settings' })
      }
    },
  }), 'session-content-search: settings route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${API}/search`,
    handler: async (req, res) => {
      const rejection = routeRejection(ctx, req)
      if (rejection !== 0) {
        res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('Forbidden')
        return
      }
      if (req.method !== 'GET') {
        json(res, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      if (index === undefined) {
        json(res, 503, { ok: false, error: 'index-unavailable' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const query = String(url.searchParams.get('q') ?? '').replaceAll('\u0000', ' ').trim().slice(0, MAX_QUERY_CHARS)
      if (query === '') {
        json(res, 200, { ok: true, items: [], files: [] })
        return
      }
      const limit = parseLimit(url.searchParams.get('limit'))
      const exclude = String(url.searchParams.get('exclude') ?? '').trim()
      // The explicit parameter is only a fallback: the Host resolves the
      // session's own directory, so the browser never has to know it.
      const cwd = String(url.searchParams.get('cwd') ?? '').trim() || sessionCwd(ctx, exclude)
      if (cwd === '' && index.options.fileNames && !noCwdWarned) {
        noCwdWarned = true
        ctx.logger?.warn?.('session-content-search: file hits are paused until a session directory is known')
      }
      try {
        const items = index.options.sessions ? index.search(query, limit, exclude) : []
        const byPath = new Map()
        if (index.options.fileContents) {
          for (const hit of await index.searchContents(query, limit, cwd)) byPath.set(hit.path, hit)
        }
        if (index.options.fileNames) {
          for (const hit of await index.searchFiles(query, limit, cwd)) {
            if (!byPath.has(hit.path)) byPath.set(hit.path, hit)
          }
        }
        json(res, 200, { ok: true, items, files: [...byPath.values()].slice(0, limit) })
      } catch (error) {
        ctx.logger?.warn?.('session-content-search: search failed', error)
        json(res, 500, { ok: false, error: 'search-failed' })
      }
      // A query refreshes the index for the *next* one instead of delaying this answer.
      if (index.stale) index.schedule(0)
    },
  }), 'session-content-search: search route')
}
