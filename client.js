/**
 * dsh-session-content-search — Client half (no build step).
 *
 * Two surfaces:
 *
 * 1. A second `@` source beside the shipped one. The shipped source finds
 *    sessions by title, id, or directory, and files by name; this one asks
 *    the Host's index what was *said* in earlier sessions and what is
 *    written inside workspace files. Picking a row inserts the same
 *    `@[label](dsh-session:…)` / `@path` reference chip the shipped source
 *    inserts, so the reference reaches the model through the existing
 *    reference pipeline.
 * 2. A settings page (Settings → 搜索) that owns the three switches, the
 *    content-search extension list, and the root directories.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-content-search',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    const NS = 'session-content-search'
    const API = '/dsh-session-content-search/api'
    const SETTINGS_SLOT = 'settings.section'
    /** Pause after the latest keystroke before a Host request; keystrokes supersede each other. */
    const DEBOUNCE_MS = 130
    /** Shortest query worth a request; one character matches almost everything. */
    const MIN_QUERY_CHARS = 2
    /** Rows asked of the Host per search. */
    const RESULT_LIMIT = 8
    /** Repeated queries reuse one result page. */
    const CACHE_TTL_MS = 30_000
    const CACHE_MAX = 40

    const zh = {
      'section.sessions': '按内容匹配的会话',
      'section.files': '匹配的文件',
      'section.subagents': '按内容匹配的子智能体',
      'untitled': '未命名会话',
      'time.now': '刚刚',
      'time.minutes': '{n}分钟前',
      'time.hours': '{n}小时前',
      'time.days': '{n}天前',
      'time.months': '{n}个月前',
      'time.years': '{n}年前',
      'settings.nav': '搜索',
      'settings.title': '会话与文件搜索',
      'settings.lead': '决定输入 @ 时能搜到什么；改完点保存，立即生效。',
      'settings.sessions': '会话正文',
      'settings.sessionsHint': '按历史会话里说过的话搜索',
      'settings.names': '文件名',
      'settings.namesHint': '按文件名或路径搜索工作区文件',
      'settings.contents': '文件正文',
      'settings.contentsHint': '搜索文件里的文字。默认关闭：开启后会把勾选后缀的文件读一遍，索引也会变大',
      'settings.extensions': '索引的文件后缀',
      'settings.extensionsHint': '这一段只影响「文件正文」：勾选的后缀才会被读取正文。文件名搜索不受此限制——docx、pdf、xlsx 都能按名字找到。Office / PDF 是压缩容器，正文暂不支持。',
      'settings.all': '全选',
      'settings.none': '清空',
      'settings.reset': '恢复默认',
      'settings.addPlaceholder': '添加后缀，如 doc',
      'settings.add': '添加',
      'settings.invalidExtension': '后缀只能是小写字母、数字或 + #，最长 12 位',
      'settings.roots': '索引目录',
      'settings.rootsHint': '每行一个绝对路径；留空表示全部已注册工作区加会话所在目录。',
      'settings.save': '保存',
      'settings.saving': '保存中…',
      'settings.saved': '已保存',
      'settings.failed': '保存失败，请重试',
      'settings.loading': '读取中…',
      'settings.loadFailed': '设置读取失败',
      'settings.retry': '重试',
      'settings.status': '已索引：会话 {sessions} · 文件名 {names}',
      'settings.statusContents': ' · 文件正文 {contents}',
      'settings.statusContentsOff': ' · 文件正文未启用',
      'settings.skipTitle': '跳过哪些目录',
      'settings.skipHint': '勾选 = 不索引（默认全勾）。点开头的目录（.git、.venv 等）始终跳过，不受这里影响。',
      'settings.addDirectory': '添加目录名，如 vendor2',
      'settings.invalidDirectory': '目录名不能含 /，最长 64 位',
      'settings.scopeTitle': '索引范围',
      'settings.scopeDefault': '默认索引你在 DSH 里登记过的全部工作区，以及每个会话所在目录。',
      'settings.scopeRestrict': '只索引我指定的目录',
      'settings.scopeRestrictHint': '打开后只走下面列出的路径，不再自动包含其它工作区',
      'settings.scopeEmpty': '还没有添加目录；留空时仍按默认范围索引。',
      'settings.addRoot': '添加目录绝对路径，如 /Users/me/code/foo',
      'settings.invalidRoot': '请填绝对路径（以 / 开头）',
      'settings.remove': '点击移除',
      'settings.inactiveBadge': '（打开「文件正文」后生效）',
    }

    const en = {
      'section.sessions': 'Matched in messages',
      'section.files': 'Matched files',
      'section.subagents': 'Subagents matched in messages',
      'untitled': 'Untitled session',
      'time.now': 'now',
      'time.minutes': '{n} min ago',
      'time.hours': '{n} h ago',
      'time.days': '{n} d ago',
      'time.months': '{n} mo ago',
      'time.years': '{n} y ago',
      'settings.nav': 'Search',
      'settings.title': 'Session and file search',
      'settings.lead': 'Decides what typing @ can find. Changes apply as soon as you save.',
      'settings.sessions': 'Session messages',
      'settings.sessionsHint': 'Search what was said in earlier sessions',
      'settings.names': 'File names',
      'settings.namesHint': 'Search workspace files by name or path',
      'settings.contents': 'File contents',
      'settings.contentsHint': 'Search text inside files. Off by default: turning it on reads every matching file once and grows the index',
      'settings.extensions': 'Indexed extensions',
      'settings.extensionsHint': 'This list only affects file contents: ticked extensions get read. File names are never filtered — .docx, .pdf and .xlsx are all findable by name. Office and PDF are compressed containers, so their text is not supported.',
      'settings.all': 'All',
      'settings.none': 'None',
      'settings.reset': 'Reset',
      'settings.addPlaceholder': 'Add an extension, e.g. doc',
      'settings.add': 'Add',
      'settings.invalidExtension': 'Use lowercase letters, digits, + or #, up to 12 characters',
      'settings.roots': 'Indexed directories',
      'settings.rootsHint': 'One absolute path per line; empty means every registered workspace plus each session directory.',
      'settings.save': 'Save',
      'settings.saving': 'Saving…',
      'settings.saved': 'Saved',
      'settings.failed': 'Could not save, try again',
      'settings.loading': 'Loading…',
      'settings.loadFailed': 'Could not load these settings',
      'settings.retry': 'Retry',
      'settings.status': 'Indexed: {sessions} sessions · {names} file names',
      'settings.statusContents': ' · {contents} file contents',
      'settings.statusContentsOff': ' · file contents off',
      'settings.skipTitle': 'Skipped directories',
      'settings.skipHint': 'Ticked means “do not index” (all ticked by default). Dot-directories such as .git and .venv are always skipped regardless of this list.',
      'settings.addDirectory': 'Add a directory name, e.g. vendor2',
      'settings.invalidDirectory': 'A directory name cannot contain / and is at most 64 characters',
      'settings.scopeTitle': 'Index scope',
      'settings.scopeDefault': 'By default every workspace registered in DSH is indexed, plus each session directory.',
      'settings.scopeRestrict': 'Only index the directories I list',
      'settings.scopeRestrictHint': 'When on, nothing outside the list below is walked',
      'settings.scopeEmpty': 'No directory added yet; an empty list keeps the default scope.',
      'settings.addRoot': 'Add an absolute path, e.g. /Users/me/code/foo',
      'settings.invalidRoot': 'Use an absolute path starting with /',
      'settings.remove': 'Click to remove',
      'settings.inactiveBadge': '(applies once file contents is on)',
    }

    /** Styles for the settings page, scoped under `.scs-`. */
    const STYLES = `
.scs-panel { display: flex; flex-direction: column; gap: 20px; max-width: 680px; }
.scs-head { display: flex; flex-direction: column; gap: 6px; }
.scs-title { margin: 0; font-size: 15px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.scs-lead { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.scs-group { display: flex; flex-direction: column; border-top: 1px solid var(--dsw-alias-border-l1); }
.scs-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 12px 0; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.scs-rowText { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.scs-rowTitle { font-size: 13px; color: var(--dsw-alias-label-primary); }
.scs-rowHint { font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.scs-switch { flex: none; position: relative; width: 36px; height: 20px; margin-top: 2px; padding: 0; border: none; border-radius: 10px; background: var(--dsw-alias-state-idle-primary); cursor: pointer; transition: background .15s ease; }
.scs-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary); }
.scs-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-bg-layer-1); transition: transform .15s ease; }
.scs-switch[aria-checked="true"]::after { transform: translateX(16px); }
.scs-switch:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.scs-section { display: flex; flex-direction: column; gap: 10px; }
.scs-section--muted .scs-chipRow { opacity: .72; }
.scs-badge { margin-left: 6px; font-size: 11px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font-weight: 400; }
.scs-row--plain { border-bottom: none; padding-bottom: 0; }
.scs-sectionHead { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.scs-sectionTitle { font-size: 13px; color: var(--dsw-alias-label-primary); }
.scs-actions { display: flex; gap: 8px; }
.scs-chipRow { display: flex; flex-wrap: wrap; gap: 6px; }
.scs-chip { padding: 3px 9px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; cursor: pointer; }
.scs-chip[aria-pressed="true"] { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.scs-chip:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.scs-inline { display: flex; gap: 8px; align-items: center; }
.scs-input, .scs-textarea { width: 100%; box-sizing: border-box; padding: 6px 9px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; }
.scs-textarea { min-height: 72px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.scs-input:focus-visible, .scs-textarea:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.scs-button { padding: 5px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; cursor: pointer; }
.scs-button:hover { background: var(--dsw-alias-bg-layer-2); }
.scs-button:disabled { opacity: .5; cursor: default; }
.scs-button--primary { border-color: transparent; background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }
.scs-foot { display: flex; align-items: center; gap: 12px; }
.scs-status { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.scs-ok { color: var(--dsw-alias-state-success-primary); }
.scs-bad { color: var(--dsw-alias-state-error-primary); }
.scs-warn { color: var(--dsw-alias-state-warn-primary); }
`

    /**
     * Build the settings page component.
     * @param t - bound translate function.
     * @returns the React component.
     */
    function createSettingsPanel(t) {
      /** One labeled row with a trailing switch. */
      function SwitchRow({ title, hint, checked, onChange, badge }) {
        return h('div', { className: 'scs-row' },
          h('div', { className: 'scs-rowText' },
            h('span', { className: 'scs-rowTitle' }, title, badge ? h('span', { className: 'scs-badge' }, badge) : null),
            h('span', { className: 'scs-rowHint' }, hint)),
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': checked ? 'true' : 'false',
            'aria-label': title,
            className: 'scs-switch',
            onClick: () => onChange(!checked),
          }))
      }

      /**
       * One section title with its bulk actions.
       * @returns the heading row.
       */
      function SectionHead({ title, actions }) {
        return h('div', { className: 'scs-sectionHead' },
          h('span', { className: 'scs-sectionTitle' }, title),
          h('div', { className: 'scs-actions' }, actions))
      }

      /**
       * A wrapping row of toggle chips.
       * @param items - chip labels.
       * @param selected - membership test for one chip.
       * @param onToggle - click handler.
       * @returns the chip row.
       */
      function Chips({ items, selected, onToggle }) {
        return h('div', { className: 'scs-chipRow' },
          items.map(item => h('button', {
            key: item,
            type: 'button',
            className: 'scs-chip',
            'aria-pressed': selected.has(item) ? 'true' : 'false',
            onClick: () => onToggle(item),
          }, item)))
      }

      /**
       * Settings page body.
       * @returns the rendered section.
       */
      return function SearchSettings() {
        const [phase, setPhase] = useState('loading')
        const [settings, setSettings] = useState(null)
        const [knownExtensions, setKnownExtensions] = useState([])
        const [knownDirectories, setKnownDirectories] = useState([])
        const [status, setStatus] = useState(null)
        const [dirty, setDirty] = useState(false)
        const [saving, setSaving] = useState(false)
        const [feedback, setFeedback] = useState('')
        const [customExtension, setCustomExtension] = useState('')
        const [customDirectory, setCustomDirectory] = useState('')
        const [newRoot, setNewRoot] = useState('')

        const load = useCallback(async () => {
          setPhase('loading')
          try {
            const response = await fetch(`${API}/settings`, { credentials: 'same-origin', cache: 'no-store' })
            const payload = await response.json()
            if (payload?.ok !== true) throw new Error('settings unavailable')
            setSettings(payload.settings)
            setKnownExtensions(Array.isArray(payload.knownExtensions) ? payload.knownExtensions : [])
            setKnownDirectories(Array.isArray(payload.knownDirectories) ? payload.knownDirectories : [])
            setStatus(payload.status ?? null)
            setDirty(false)
            setFeedback('')
            setPhase('ready')
          } catch {
            setPhase('error')
          }
        }, [])

        useEffect(() => {
          void load()
        }, [load])

        const patch = useCallback((next) => {
          setSettings(previous => ({ ...previous, ...next }))
          setDirty(true)
          setFeedback('')
        }, [])

        const selectedExtensions = useMemo(() => new Set(settings?.contentExtensions ?? []), [settings])
        const extensionChips = useMemo(() => {
          const extra = [...selectedExtensions].filter(extension => !knownExtensions.includes(extension))
          return [...knownExtensions, ...extra]
        }, [knownExtensions, selectedExtensions])

        const skippedDirectories = useMemo(() => new Set(settings?.skipDirectories ?? []), [settings])
        const directoryChips = useMemo(() => {
          const extra = [...skippedDirectories].filter(name => !knownDirectories.includes(name))
          return [...knownDirectories, ...extra]
        }, [knownDirectories, skippedDirectories])

        const toggleIn = (list, value) => (list.includes(value) ? list.filter(item => item !== value) : [...list, value])

        const addCustomExtension = () => {
          const extension = customExtension.trim().toLowerCase().replace(/^\.+/u, '')
          if (!/^[a-z0-9][a-z0-9+#]{0,11}$/u.test(extension)) {
            setFeedback('invalidExtension')
            return
          }
          patch({ contentExtensions: [...new Set([...selectedExtensions, extension])] })
          setCustomExtension('')
          setFeedback('')
        }

        const addCustomDirectory = () => {
          const name = customDirectory.trim().toLowerCase().replace(/^[./\\]+|\/+$/gu, '')
          if (name === '' || name.includes('/') || name.length > 64) {
            setFeedback('invalidDirectory')
            return
          }
          patch({ skipDirectories: [...new Set([...skippedDirectories, name])] })
          setCustomDirectory('')
          setFeedback('')
        }

        const addRoot = () => {
          const root = newRoot.trim()
          if (!root.startsWith('/')) {
            setFeedback('invalidRoot')
            return
          }
          patch({ roots: [...new Set([...(settings?.roots ?? []), root])], restrictRoots: true })
          setNewRoot('')
          setFeedback('')
        }

        const save = async () => {
          if (settings === null || saving) return
          setSaving(true)
          try {
            const response = await fetch(`${API}/settings`, {
              method: 'POST',
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ settings }),
            })
            const payload = await response.json()
            if (payload?.ok !== true) throw new Error('save failed')
            setSettings(payload.settings)
            setStatus(payload.status ?? status)
            setDirty(false)
            setFeedback('saved')
            // Counts climb as the background pass runs; refresh them shortly after.
            setTimeout(() => { void load() }, 2500)
          } catch {
            setFeedback('failed')
          } finally {
            setSaving(false)
          }
        }

        const statusLine = status === null
          ? ''
          : t('settings.status', { sessions: status.sessions ?? 0, names: status.fileNames ?? 0 })
            + (status.contentIndexed === true
              ? t('settings.statusContents', { contents: status.fileContents ?? 0 })
              : t('settings.statusContentsOff'))

        const feedbackText = feedback === 'saved' ? t('settings.saved')
          : feedback === 'failed' ? t('settings.failed')
            : feedback === 'invalidExtension' ? t('settings.invalidExtension')
              : feedback === 'invalidDirectory' ? t('settings.invalidDirectory')
                : feedback === 'invalidRoot' ? t('settings.invalidRoot') : ''
        const feedbackClass = feedback === 'saved' ? 'scs-status scs-ok'
          : feedback === 'failed' ? 'scs-status scs-bad'
            : feedback === '' ? 'scs-status' : 'scs-status scs-warn'

        if (phase === 'loading') {
          return h('div', { className: 'scs-panel' }, h('style', null, STYLES),
            h('p', { className: 'scs-status' }, t('settings.loading')))
        }
        if (phase === 'error' || settings === null) {
          return h('div', { className: 'scs-panel' }, h('style', null, STYLES),
            h('p', { className: 'scs-status scs-bad' }, t('settings.loadFailed')),
            h('div', null, h('button', { type: 'button', className: 'scs-button', onClick: () => { void load() } }, t('settings.retry'))))
        }

        const contentsOn = settings.fileContents === true

        return h('div', { className: 'scs-panel' },
          h('style', null, STYLES),
          h('div', { className: 'scs-head' },
            h('h2', { className: 'scs-title' }, t('settings.title')),
            h('p', { className: 'scs-lead' }, t('settings.lead'))),

          h('div', { className: 'scs-group' },
            h(SwitchRow, {
              title: t('settings.sessions'),
              hint: t('settings.sessionsHint'),
              checked: settings.sessions,
              onChange: value => patch({ sessions: value }),
            }),
            h(SwitchRow, {
              title: t('settings.names'),
              hint: t('settings.namesHint'),
              checked: settings.fileNames,
              onChange: value => patch({ fileNames: value }),
            }),
            h(SwitchRow, {
              title: t('settings.contents'),
              hint: t('settings.contentsHint'),
              checked: contentsOn,
              onChange: value => patch({ fileContents: value }),
            })),

          h('div', { className: contentsOn ? 'scs-section' : 'scs-section scs-section--muted' },
            h(SectionHead, {
              title: `${t('settings.extensions')}（${selectedExtensions.size}）${contentsOn ? '' : ` ${t('settings.inactiveBadge')}`}`,
              actions: [
                h('button', { key: 'all', type: 'button', className: 'scs-button', onClick: () => patch({ contentExtensions: [...new Set([...knownExtensions, ...selectedExtensions])] }) }, t('settings.all')),
                h('button', { key: 'none', type: 'button', className: 'scs-button', onClick: () => patch({ contentExtensions: [] }) }, t('settings.none')),
                h('button', { key: 'reset', type: 'button', className: 'scs-button', onClick: () => patch({ contentExtensions: [...knownExtensions] }) }, t('settings.reset')),
              ],
            }),
            h(Chips, {
              items: extensionChips,
              selected: selectedExtensions,
              onToggle: extension => patch({ contentExtensions: toggleIn([...selectedExtensions], extension) }),
            }),
            h('div', { className: 'scs-inline' },
              h('input', {
                className: 'scs-input',
                type: 'text',
                value: customExtension,
                placeholder: t('settings.addPlaceholder'),
                onChange: event => setCustomExtension(event.target.value),
                onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); addCustomExtension() } },
              }),
              h('button', { type: 'button', className: 'scs-button', onClick: addCustomExtension }, t('settings.add'))),
            h('p', { className: 'scs-rowHint' }, t('settings.extensionsHint'))),

          h('div', { className: 'scs-section' },
            h(SectionHead, {
              title: t('settings.skipTitle'),
              actions: [
                h('button', { key: 'all', type: 'button', className: 'scs-button', onClick: () => patch({ skipDirectories: [...new Set([...knownDirectories, ...skippedDirectories])] }) }, t('settings.all')),
                h('button', { key: 'none', type: 'button', className: 'scs-button', onClick: () => patch({ skipDirectories: [] }) }, t('settings.none')),
                h('button', { key: 'reset', type: 'button', className: 'scs-button', onClick: () => patch({ skipDirectories: [...knownDirectories] }) }, t('settings.reset')),
              ],
            }),
            h(Chips, {
              items: directoryChips,
              selected: skippedDirectories,
              onToggle: name => patch({ skipDirectories: toggleIn([...skippedDirectories], name) }),
            }),
            h('div', { className: 'scs-inline' },
              h('input', {
                className: 'scs-input',
                type: 'text',
                value: customDirectory,
                placeholder: t('settings.addDirectory'),
                onChange: event => setCustomDirectory(event.target.value),
                onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); addCustomDirectory() } },
              }),
              h('button', { type: 'button', className: 'scs-button', onClick: addCustomDirectory }, t('settings.add'))),
            h('p', { className: 'scs-rowHint' }, t('settings.skipHint'))),

          h('div', { className: 'scs-section' },
            h('span', { className: 'scs-sectionTitle' }, t('settings.scopeTitle')),
            h('p', { className: 'scs-rowHint' }, t('settings.scopeDefault')),
            h('div', { className: 'scs-row scs-row--plain' },
              h('div', { className: 'scs-rowText' },
                h('span', { className: 'scs-rowTitle' }, t('settings.scopeRestrict')),
                h('span', { className: 'scs-rowHint' }, t('settings.scopeRestrictHint'))),
              h('button', {
                type: 'button',
                role: 'switch',
                'aria-checked': settings.restrictRoots ? 'true' : 'false',
                'aria-label': t('settings.scopeRestrict'),
                className: 'scs-switch',
                onClick: () => patch({ restrictRoots: !settings.restrictRoots }),
              })),
            settings.restrictRoots ? h('div', null,
              (settings.roots ?? []).length === 0
                ? h('p', { className: 'scs-rowHint' }, t('settings.scopeEmpty'))
                : h('div', { className: 'scs-chipRow' },
                  (settings.roots ?? []).map(root => h('button', {
                    key: root,
                    type: 'button',
                    className: 'scs-chip',
                    'aria-pressed': 'true',
                    title: t('settings.remove'),
                    onClick: () => patch({ roots: (settings.roots ?? []).filter(item => item !== root) }),
                  }, `${root} ×`))),
              h('div', { className: 'scs-inline' },
                h('input', {
                  className: 'scs-input',
                  type: 'text',
                  value: newRoot,
                  placeholder: t('settings.addRoot'),
                  onChange: event => setNewRoot(event.target.value),
                  onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); addRoot() } },
                }),
                h('button', { type: 'button', className: 'scs-button', onClick: addRoot }, t('settings.add')))) : null),

          h('div', { className: 'scs-foot' },
            h('button', {
              type: 'button',
              className: 'scs-button scs-button--primary',
              disabled: saving || !dirty,
              onClick: () => { void save() },
            }, saving ? t('settings.saving') : t('settings.save')),
            h('span', { className: feedbackClass }, feedbackText),
            h('span', { className: 'scs-status' }, statusLine)))
      }
    }

    /**
     * The settings navigation glyph: the same document with a highlighted line
     * as the plugin icon, drawn monochrome so the nav row's color applies.
     * @param size - requested square edge in pixels.
     * @returns the inline SVG.
     */
    function SettingsIcon({ size }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 36 36',
        'aria-hidden': true,
        focusable: false,
      }, h('g', { fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', {
          d: 'M11 4.6h9.6L26 10.1v19.4a2.6 2.6 0 0 1-2.6 2.6H11a2.6 2.6 0 0 1-2.6-2.6V7.2A2.6 2.6 0 0 1 11 4.6Z',
          strokeWidth: 2.1,
          fill: 'currentColor',
          fillOpacity: 0.12,
        }),
        h('path', { d: 'M20.4 4.9v5.2h5.2', strokeWidth: 2.1 }),
        h('path', { d: 'M12.6 13.6h10.2', strokeWidth: 1.8, opacity: 0.55 }),
        h('path', { d: 'M12.6 18.1h7.8', strokeWidth: 3.4 }),
        h('path', { d: 'M12.6 22.6h10.2', strokeWidth: 1.8, opacity: 0.55 })))
    }

    /** Result pages from the last few queries. */
    const cache = new Map()

    /**
     * Encode the canonical session URI the Host decodes.
     * @param sessionId - opaque session id.
     * @returns `dsh-session:` URI with a base64url JSON payload.
     */
    function encodeSessionUri(sessionId) {
      const bytes = new TextEncoder().encode(JSON.stringify(sessionId))
      let binary = ''
      for (const byte of bytes) binary += String.fromCharCode(byte)
      const base64 = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
      return `dsh-session:${base64}`
    }

    /**
     * Render the canonical Markdown mention the Host parses into a reference.
     * @param sessionId - referenced session.
     * @param label - display label, escaped for the Markdown link text.
     * @returns `@[label](dsh-session:…)`.
     */
    function formatMention(sessionId, label) {
      const escaped = String(label).replace(/[\\\]]/gu, match => `\\${match}`)
      return `@[${escaped}](${encodeSessionUri(sessionId)})`
    }

    /**
     * Render one workspace-relative path as the `@file` mention the Host parses.
     * @param path - path relative to the session directory.
     * @returns mention text, or undefined for a path the grammar cannot carry.
     */
    function formatFileMention(path) {
      if (/[\u0000-\u001f\u007f-\u009f"]/u.test(path)) return undefined
      return /\s/u.test(path) ? `@"${path}"` : `@${path}`
    }

    /**
     * Collapse whitespace and cap length for one single-line menu description.
     * @param text - raw snippet.
     * @param max - maximum characters.
     * @returns the collapsed text.
     */
    function condense(text, max) {
      const collapsed = String(text ?? '').replace(/\s+/gu, ' ').trim()
      if (collapsed.length <= max) return collapsed
      return `${collapsed.slice(0, Math.max(0, max - 1)).trimEnd()}…`
    }

    /**
     * Resolve a promise after a delay unless the request is superseded.
     * @param ms - delay.
     * @param signal - supersession signal.
     * @returns whether the delay completed without abort.
     */
    function delay(ms, signal) {
      return new Promise((resolve) => {
        if (signal.aborted) {
          resolve(false)
          return
        }
        const onAbort = () => {
          clearTimeout(timer)
          resolve(false)
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolve(true)
        }, ms)
        signal.addEventListener('abort', onAbort, { once: true })
      })
    }

    /**
     * Read one cached result page.
     * @param key - cache key.
     * @returns the cached rows, or undefined when absent or stale.
     */
    function readCache(key) {
      const entry = cache.get(key)
      if (entry === undefined) return undefined
      if (Date.now() - entry.at > CACHE_TTL_MS) {
        cache.delete(key)
        return undefined
      }
      return entry.items
    }

    /**
     * Store one result page, keeping the cache small and old entries out.
     * @param key - cache key.
     * @param items - rows to reuse.
     */
    function writeCache(key, items) {
      cache.delete(key)
      cache.set(key, { at: Date.now(), items })
      while (cache.size > CACHE_MAX) {
        const oldest = cache.keys().next()
        if (oldest.done === true) break
        cache.delete(oldest.value)
      }
    }

    return {
      inject: ['inputTriggers', 'locale', 'slots'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-content-search: dictionaries')
        const t = ctx.locale.bind(NS)
        const triggers = ctx.get('inputTriggers')
        console.info('[session-content-search] ready: type @ to search sessions, file names, and file contents')
        let disabled = false
        let warnedNoFiles = false

        /**
         * Fetch one result page holding both session and file rows.
         * @param query - trimmed phrase.
         * @param exclude - session id that cannot reference itself.
         * @param signal - supersession signal.
         * @returns session and file rows.
         */
        async function lookupMenu(query, exclude, signal) {
          const key = `${query}\u0000${exclude}\u0000menu`
          const cached = readCache(key)
          if (cached !== undefined) return cached
          if (disabled) return { items: [], files: [] }
          if (!(await delay(DEBOUNCE_MS, signal))) return { items: [], files: [] }
          try {
            const params = new URLSearchParams({ q: query, limit: String(RESULT_LIMIT) })
            if (exclude !== '') params.set('exclude', exclude)
            const response = await fetch(`${API}/search?${params.toString()}`, {
              credentials: 'same-origin',
              cache: 'no-store',
              signal,
            })
            if (response.status === 503) {
              disabled = true
              console.warn('[session-content-search] the Host index is unavailable')
              return { items: [], files: [] }
            }
            if (!response.ok) return { items: [], files: [] }
            const payload = await response.json()
            if (payload?.ok !== true) return { items: [], files: [] }
            const page = {
              items: Array.isArray(payload.items) ? payload.items : [],
              files: Array.isArray(payload.files) ? payload.files : [],
            }
            writeCache(key, page)
            return page
          } catch (error) {
            if (signal.aborted || error?.name === 'AbortError') return { items: [], files: [] }
            console.warn('[session-content-search] search failed:', error)
            return { items: [], files: [] }
          }
        }

        /**
         * Format how long ago a session was last spoken in.
         * @param time - epoch milliseconds.
         * @returns localized bucket text.
         */
        function ageOf(time) {
          const minutes = Math.max(0, Math.floor((Date.now() - time) / 60_000))
          if (minutes < 1) return t('time.now')
          if (minutes < 60) return t('time.minutes', { n: minutes })
          const hours = Math.floor(minutes / 60)
          if (hours < 24) return t('time.hours', { n: hours })
          const days = Math.floor(hours / 24)
          if (days < 30) return t('time.days', { n: days })
          const months = Math.floor(days / 30)
          if (months < 12) return t('time.months', { n: months })
          return t('time.years', { n: Math.floor(months / 12) })
        }

        /**
         * Project one session hit into a menu candidate.
         * @param hit - Host session row.
         * @returns the candidate.
         */
        function toSessionCandidate(hit) {
          const id = String(hit.id ?? '')
          const title = typeof hit.title === 'string' && hit.title.trim() !== ''
            ? hit.title.trim()
            : `${t('untitled')} ${id.slice(-6)}`
          const snippet = condense(hit.snippet, 96)
          const age = ageOf(Number.isFinite(hit.time) ? hit.time : Date.now())
          return {
            name: title,
            description: snippet === '' ? age : `${age} · ${snippet}`,
            icon: 'session',
            section: hit.kind === 'subagent' ? t('section.subagents') : t('section.sessions'),
            value: JSON.stringify({ kind: 'session', label: title, mention: formatMention(id, title) }),
          }
        }

        /**
         * Project one file hit into a menu candidate.
         * @param row - Host file row.
         * @returns the candidate, or undefined when its path cannot become a mention.
         */
        function toFileCandidate(row) {
          const path = String(row.path ?? '')
          const mention = formatFileMention(path)
          if (mention === undefined) return undefined
          const slash = path.lastIndexOf('/')
          const name = path.slice(slash + 1)
          const directory = slash < 0 ? '' : path.slice(0, slash)
          const snippet = condense(row.snippet, 72)
          const detail = [directory === '' ? undefined : directory, snippet === '' ? undefined : snippet]
            .filter(part => part !== undefined)
            .join(' · ')
          return {
            name,
            ...(detail === '' ? {} : { description: detail }),
            icon: 'file',
            section: t('section.files'),
            value: JSON.stringify({ kind: 'file', path, mention, label: name }),
          }
        }

        const source = {
          trigger: '@',
          name: 'content',
          // Ahead of the shipped reference group: content matches answer the
          // question the menu is usually opened for, and an empty page simply
          // disappears instead of leaving a heading behind.
          order: -10,
          showGroupTitle: false,
          async candidates(session, req) {
            // Directory browsing belongs to the shipped source alone: a quoted
            // path, a Tab drill, or a trailing slash all mean "list this
            // folder", and our rows above that listing only get in the way.
            if (req.quoted === true || req.drilled === true) return []
            const query = String(req.query ?? '').trim()
            if (query.length < MIN_QUERY_CHARS) return []
            if (query.endsWith('/')) return []
            const page = await lookupMenu(query, String(session.sessionId ?? ''), req.signal)
            if (req.signal.aborted) return []
            if (page.files.length === 0 && page.items.length > 0 && !warnedNoFiles) {
              warnedNoFiles = true
              console.warn('[session-content-search] the Host returned sessions but no files; check the settings page')
            }
            return [
              ...page.items.map(toSessionCandidate),
              ...page.files.map(toFileCandidate).filter(candidate => candidate !== undefined),
            ]
          },
          onPick(pick) {
            const value = pick.candidate.value
            if (value === undefined) return undefined
            let parsed
            try {
              parsed = JSON.parse(value)
            } catch {
              return undefined
            }
            if (typeof parsed?.mention !== 'string') return undefined
            if (parsed.kind === 'file') {
              return {
                insert: {
                  source: 'reference',
                  ref: parsed.mention,
                  label: String(parsed.label ?? parsed.path ?? ''),
                  appearance: 'file',
                  clipboardText: parsed.mention,
                },
              }
            }
            if (parsed.kind !== 'session') return undefined
            return {
              insert: {
                source: 'reference',
                ref: parsed.mention,
                label: String(parsed.label ?? ''),
                appearance: 'session',
                clipboardText: parsed.mention,
              },
            }
          },
        }

        ctx.effect(() => triggers.registerSource(source), 'session-content-search: @ content source')

        // Settings → 搜索: the three switches, the extension list, and roots.
        const Panel = createSettingsPanel(t)
        ctx.effect(() => ctx.slots.inject(SETTINGS_SLOT, () => ctx.slots.register({
          name: SETTINGS_SLOT,
          id: 'session-content-search',
          order: 20,
          label: () => t('settings.nav'),
        }, Panel)), 'session-content-search: settings section')

        // The shell draws the nav row but takes the glyph from this slot; its
        // own fallback is a generic gear.
        ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'session-content-search',
          order: 20,
        }, SettingsIcon)), 'session-content-search: settings icon')
      },
    }
  },
})
