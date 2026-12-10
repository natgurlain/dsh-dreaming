/**
 * Browser half of `@natgurlain/dsh-dreaming`: a **Memory** page in Settings.
 *
 * Pick a memory (global, or one project); see the notes loaded into every
 * chat there, the global notes it loads too, the rest of what it keeps, and
 * its skills. Check for notes that contradict each other and settle each
 * pair; reword or forget a note; undo the last change. Every change is a new
 * memory version, which `/dream rollback` also takes back.
 *
 * Data comes from `POST api/dreaming.memory` (reconcile.ts).
 * Hand-written for DSH's module loader (no build step): `pnpm run build`
 * copies it to lib/client.js.
 */
window.__ModuleLoader__.load({
  id: '@natgurlain/dsh-dreaming',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const API_ROUTE = 'api/dreaming.memory'
    const NS = 'dreaming'
    const SECTION_ID = 'dreaming-memory'
    const STYLE_ID = '@natgurlain/dsh-dreaming/MemorySection'
    const PAGE = 60
    const inject = ['slots', 'locale']

    const dictionaries = {
      en: {
        nav: 'Memory',
        title: 'Memory',
        subtitle: 'What the agent remembers from your chats, for each project',
        pick: 'Memory',
        filter: 'Filter notes',
        global: 'All projects (global)',
        'store.notes': '{0} notes',
        'store.conflicts': '{0} to settle',
        'store.conflicts.one': '1 to settle',
        version: 'version {0}',
        undo: 'Undo last change',
        check: 'Check for contradictions',
        checking: 'Checking…',
        checked: 'checked {0}',
        stale: 'notes changed since',
        never: 'not checked yet',
        working: 'Working…',
        failed: 'Could not do that: {0}',
        unavailable: 'This page has no connection to its plugin. Restart DSH after installing or updating dsh-dreaming.',
        readOnly: 'This is a copy of another machine\'s memory. Change it on that machine.',
        busy: 'A dream is running for this memory. Changes wait until it has finished.',
        'conflicts.title': 'Notes that contradict each other',
        'conflicts.none': 'No contradictions found.',
        'conflicts.hint': 'The agent loads both notes of each pair. Keep one, keep both if they are about different situations, or merge them into one.',
        keepThis: 'Keep this one',
        keepBoth: 'Keep both',
        merge: 'Merge…',
        mergeSave: 'Save merged note',
        cancel: 'Cancel',
        globalTag: 'global',
        globalLoses: 'Kept in other projects; not loaded here.',
        'loaded.title': 'Loaded into every chat here',
        'loaded.none': 'Nothing is loaded yet.',
        'global.title': 'Also loaded here from global memory',
        'global.hidden': 'not loaded here',
        loadAgain: 'Load here again',
        'stored.title': 'Kept for search ({0})',
        'stored.hint': 'The agent finds these with the memory search tool when they are relevant.',
        more: 'Show {0} more',
        'skills.title': 'Skills ({0})',
        edit: 'Edit',
        save: 'Save',
        forget: 'Forget',
        sure: 'Forget it?',
        'meta.since': 'since {0}',
        'meta.chats': 'from {0} chats',
        'meta.chats.one': 'from 1 chat',
        'meta.projects': 'from {0} projects',
        'meta.unhelpful': 'did not help',
        'kind.preference': 'preference', 'kind.fact': 'fact', 'kind.procedure': 'how-to', 'kind.correction': 'correction', 'kind.decision': 'decision',
        'auto.title': 'Settled automatically ({0})',
        'auto.hint': 'Dreaming checks every memory after each run. A project\'s own note wins there over a global one; otherwise the newer note wins.',
        'auto.kept': 'Kept',
        'auto.removed': 'Removed',
        'auto.hidden': 'Not loaded here (global)',
        'auto.undo': 'Undo',
        'store.settled': '{0} settled',
        undoHint: 'Every change is a new version: Undo, or /dream rollback in that project, takes it back.',
      },
      zh: {
        nav: '记忆',
        title: '记忆',
        subtitle: '智能体从各个项目的对话中记住的内容',
        pick: '记忆',
        filter: '筛选笔记',
        global: '所有项目（全局）',
        'store.notes': '{0} 条笔记',
        'store.conflicts': '{0} 处待处理',
        version: '版本 {0}',
        undo: '撤销上次更改',
        check: '检查互相矛盾的笔记',
        checking: '检查中…',
        checked: '检查于 {0}',
        stale: '之后笔记有变化',
        never: '尚未检查',
        working: '处理中…',
        failed: '无法完成：{0}',
        unavailable: '此页面未连接到插件。安装或更新 dsh-dreaming 后请重启 DSH。',
        readOnly: '这是另一台机器记忆的副本。请在那台机器上修改。',
        busy: '这份记忆正在整理中，结束后才能修改。',
        'conflicts.title': '互相矛盾的笔记',
        'conflicts.none': '没有发现矛盾。',
        'conflicts.hint': '智能体会同时加载每对中的两条笔记。保留一条；如果它们针对不同情况则都保留；或合并为一条。',
        keepThis: '保留这条',
        keepBoth: '都保留',
        merge: '合并…',
        mergeSave: '保存合并后的笔记',
        cancel: '取消',
        globalTag: '全局',
        globalLoses: '在其他项目中保留，此处不加载。',
        'loaded.title': '此处每次对话都会加载',
        'loaded.none': '尚未加载任何内容。',
        'global.title': '此处也会加载的全局记忆',
        'global.hidden': '此处不加载',
        loadAgain: '在此处重新加载',
        'stored.title': '供搜索使用（{0}）',
        'stored.hint': '相关时，智能体会用记忆搜索工具找到这些笔记。',
        more: '再显示 {0} 条',
        'skills.title': '技能（{0}）',
        edit: '编辑',
        save: '保存',
        forget: '删除',
        sure: '确定删除？',
        'meta.since': '自 {0}',
        'meta.chats': '来自 {0} 次对话',
        'meta.projects': '来自 {0} 个项目',
        'meta.unhelpful': '没有帮助',
        'kind.preference': '偏好', 'kind.fact': '事实', 'kind.procedure': '做法', 'kind.correction': '纠正', 'kind.decision': '决定',
        'auto.title': '已自动处理（{0}）',
        'auto.hint': '每次整理后都会检查所有记忆。项目自己的笔记优先于全局笔记；否则保留较新的笔记。',
        'auto.kept': '保留',
        'auto.removed': '已删除',
        'auto.hidden': '此处不加载（全局）',
        'auto.undo': '撤销',
        'store.settled': '已处理 {0} 处',
        undoHint: '每次更改都是一个新版本：撤销，或在该项目中使用 /dream rollback，即可恢复。',
      },
    }
    for (const key of Object.keys(dictionaries.en)) if (key.endsWith('.one')) dictionaries.zh[key] = dictionaries.zh[key.slice(0, -4)]

    function translator(t) {
      const look = typeof t === 'function' ? t : (key) => dictionaries.en[key] ?? key
      return (key, ...values) => {
        const template = look(values[0] === 1 && dictionaries.en[`${key}.one`] !== undefined ? `${key}.one` : key)
        return String(template).replace(/\{(\d)\}/g, (whole, index) => values[index] === undefined ? whole : String(values[index]))
      }
    }

    function day(value) {
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    }
    function moment(value) {
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    }

    async function call(body, timeout = 30_000) {
      const transport = window.__DSH_TRANSPORT__
      const send = typeof transport?.fetch === 'function' ? transport.fetch : (input, init) => fetch(input, init)
      const response = await send(API_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      })
      if (response.status === 404) { const error = new Error('unavailable'); error.unavailable = true; throw error }
      let result = null
      try { result = await response.json() } catch { /* not JSON */ }
      if (result === null || result.ok !== true) throw new Error(result?.message ?? result?.error ?? `HTTP ${response.status}`)
      return result.data
    }

    function installStyle() {
      if (typeof document === 'undefined') return () => {}
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_ID)}]`) !== null) return () => {}
      const style = document.createElement('style')
      style.dataset.plugin = '@natgurlain/dsh-dreaming'
      style.dataset.pluginCss = STYLE_ID
      style.textContent = [
        '.dshMem{container-type:inline-size;--mem-warn:#9a5b00;--mem-fail:#c62f2f;display:flex;flex-direction:column;gap:16px;padding:8px 0 24px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}',
        'body[data-ds-dark-theme] .dshMem{--mem-warn:#e9a23b;--mem-fail:#ff7b72}',
        '.dshMem p,.dshMem h2,.dshMem h3,.dshMem ul{margin:0;padding:0}',
        '.dshMem .dshMemTitle{font-size:16px;font-weight:600;line-height:24px}',
        '.dshMemSub,.dshMemMeta,.dshMemHint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}',
        '.dshMemBar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
        '.dshMemSelect,.dshMemInput,.dshMemArea{height:32px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;min-width:0}',
        '.dshMemSelect{flex:1 1 260px}.dshMemInput{flex:1 1 160px}',
        '.dshMemArea{width:100%;height:auto;min-height:72px;padding:8px 10px;line-height:20px;resize:vertical;box-sizing:border-box}',
        '.dshMemButton{flex:none;height:28px;padding:0 12px;border:none;border-radius:14px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}',
        '.dshMemButton:hover{background:var(--dsw-alias-interactive-bg-hover)}',
        '.dshMemButton:disabled{cursor:default;opacity:.6}',
        '.dshMemButton[data-danger=true]{color:var(--mem-fail)}',
        '.dshMemLink{border:none;background:none;padding:0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}',
        '.dshMemLink:hover{color:var(--dsw-alias-label-primary)}.dshMemLink[data-danger=true]{color:var(--mem-fail)}',
        '.dshMemCard{display:flex;flex-direction:column;gap:6px;padding:12px 16px;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-xl,14px);background:var(--dsw-alias-settings-card-fill,transparent);min-width:0}',
        '.dshMem .dshMemCardTitle{font-size:14px;font-weight:600;line-height:22px}',
        '.dshMemCard[data-warn=true]{border-color:var(--mem-warn)}',
        '.dshMemList{list-style:none;display:flex;flex-direction:column}',
        '.dshMemNote{display:flex;flex-direction:column;gap:2px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2))}',
        '.dshMemNote:first-child{border-top:none}',
        '.dshMemNote[data-hidden=true] .dshMemText{text-decoration:line-through;color:var(--dsw-alias-label-tertiary)}',
        '.dshMemText{overflow-wrap:anywhere}',
        '.dshMemRow{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center}',
        '.dshMemTag{display:inline-block;margin-right:6px;padding:0 6px;border-radius:6px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:18px}',
        '.dshMemPair{display:grid;grid-template-columns:1fr 1fr;gap:10px;padding:10px 0;border-top:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2))}',
        '.dshMemPair:first-of-type{border-top:none}',
        '.dshMemWhy{grid-column:1/-1;color:var(--dsw-alias-label-secondary)}',
        '.dshMemSide{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:10px;background:var(--dsw-alias-bg-module-platform)}',
        '.dshMemSide>.dshMemButton{align-self:flex-start;background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-l1))}',
        '.dshMemActions{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:8px}',
        '.dshMemMerge{grid-column:1/-1;display:flex;flex-direction:column;gap:6px}',
        '.dshMemFailed{color:var(--mem-fail)}',
        '.dshMem summary{width:fit-content;color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:600;cursor:pointer}',
        '@container (max-width:520px){.dshMemPair{grid-template-columns:1fr}}',
      ].join('\n')
      document.head.appendChild(style)
      return () => { style.remove() }
    }

    function storeOption(store, tr) {
      const name = store.key === 'global' ? tr('global') : store.host === undefined ? store.name : `${store.name} (${store.host})`
      const parts = [name, tr('store.notes', store.notes)]
      if (store.conflicts > 0) parts.push(`⚠ ${tr('store.conflicts', store.conflicts)}`)
      if (store.settled > 0) parts.push(tr('store.settled', store.settled))
      return parts.join(' · ')
    }

    /** One note: its text, a line of facts, and Edit / Forget. */
    function NoteItem({ note, tr, locked, act }) {
      const [editing, setEditing] = useState(false)
      const [text, setText] = useState(note.text)
      const [confirm, setConfirm] = useState(false)
      useEffect(() => { setText(note.text); setEditing(false); setConfirm(false) }, [note.text])
      const meta = [
        tr(`kind.${note.kind}`),
        tr('meta.since', day(note.firstSeen)),
        note.projects === undefined ? tr('meta.chats', note.sources) : tr('meta.projects', note.projects),
        note.unhelpful ? tr('meta.unhelpful') : null,
      ].filter(Boolean).join(' · ')
      return h('li', { className: 'dshMemNote' },
        editing
          ? h('textarea', { className: 'dshMemArea', value: text, maxLength: 600, onChange: (event) => setText(event.target.value), 'aria-label': tr('edit') })
          : h('p', { className: 'dshMemText' }, note.text),
        h('div', { className: 'dshMemRow' },
          h('span', { className: 'dshMemMeta' }, meta),
          locked ? null : editing
            ? h(React.Fragment, null,
              h('button', { type: 'button', className: 'dshMemLink', onClick: () => { void act({ op: 'edit', id: note.id, text }) } }, tr('save')),
              h('button', { type: 'button', className: 'dshMemLink', onClick: () => { setEditing(false); setText(note.text) } }, tr('cancel')))
            : h(React.Fragment, null,
              h('button', { type: 'button', className: 'dshMemLink', onClick: () => setEditing(true) }, tr('edit')),
              h('button', { type: 'button', className: 'dshMemLink', 'data-danger': confirm ? 'true' : 'false', onClick: () => { if (confirm) void act({ op: 'forget', id: note.id }); else setConfirm(true) }, onBlur: () => setConfirm(false) }, confirm ? tr('sure') : tr('forget')))))
    }

    function Side({ id, text, tr, locked, onKeep }) {
      const global = id.startsWith('g:')
      return h('div', { className: 'dshMemSide' },
        h('p', { className: 'dshMemText' }, global ? h('span', { className: 'dshMemTag' }, tr('globalTag')) : null, text ?? id),
        locked ? null : h('button', { type: 'button', className: 'dshMemButton', onClick: onKeep, title: global ? undefined : undefined }, tr('keepThis')))
    }

    function Pair({ pair, tr, locked, act }) {
      const [merging, setMerging] = useState(false)
      const [text, setText] = useState('')
      return h('div', { className: 'dshMemPair' },
        pair.why === '' ? null : h('p', { className: 'dshMemWhy' }, pair.why),
        h(Side, { id: pair.a, text: pair.aText, tr, locked, onKeep: () => { void act({ op: 'resolve', a: pair.a, b: pair.b, choice: 'a' }) } }),
        h(Side, { id: pair.b, text: pair.bText, tr, locked, onKeep: () => { void act({ op: 'resolve', a: pair.a, b: pair.b, choice: 'b' }) } }),
        locked ? null : merging
          ? h('div', { className: 'dshMemMerge' },
            h('textarea', { className: 'dshMemArea', value: text, maxLength: 600, onChange: (event) => setText(event.target.value), 'aria-label': tr('merge') }),
            h('div', { className: 'dshMemRow' },
              h('button', { type: 'button', className: 'dshMemButton', disabled: text.trim() === '', onClick: () => { void act({ op: 'resolve', a: pair.a, b: pair.b, choice: 'merge', text }) } }, tr('mergeSave')),
              h('button', { type: 'button', className: 'dshMemLink', onClick: () => setMerging(false) }, tr('cancel'))))
          : h('div', { className: 'dshMemActions' },
            h('button', { type: 'button', className: 'dshMemButton', onClick: () => { void act({ op: 'resolve', a: pair.a, b: pair.b, choice: 'both' }) } }, tr('keepBoth')),
            h('button', { type: 'button', className: 'dshMemButton', onClick: () => { setText(`${pair.aText ?? ''} ${pair.bText ?? ''}`.trim()); setMerging(true) } }, tr('merge'))),
        pair.a.startsWith('g:') || pair.b.startsWith('g:') ? h('p', { className: 'dshMemHint', style: { gridColumn: '1/-1' } }, tr('globalLoses')) : null)
    }

    function matches(filter, ...texts) {
      if (filter === '') return true
      const words = filter.toLowerCase().split(/\s+/).filter(Boolean)
      const hay = texts.join(' ').toLowerCase()
      return words.every((word) => hay.includes(word))
    }

    function MemorySection({ t }) {
      const tr = translator(t)
      const [stores, setStores] = useState(null)
      const [key, setKey] = useState('global')
      const [detail, setDetail] = useState(null)
      const [busy, setBusy] = useState(null)
      const [error, setError] = useState(null)
      const [unavailable, setUnavailable] = useState(false)
      const [filter, setFilter] = useState('')
      const [shown, setShown] = useState(PAGE)
      const generation = useRef(0)

      const fail = useCallback((err) => {
        if (err?.unavailable) setUnavailable(true)
        else setError(err instanceof Error ? err.message : String(err))
      }, [])

      const loadStores = useCallback(async () => {
        try { setStores((await call({ op: 'overview' })).stores) } catch (err) { fail(err) }
      }, [fail])

      const loadDetail = useCallback(async (which) => {
        const mine = ++generation.current
        setBusy('load')
        try {
          const data = await call({ op: 'detail', key: which })
          if (mine === generation.current) { setDetail(data); setError(null) }
        } catch (err) { if (mine === generation.current) fail(err) } finally { if (mine === generation.current) setBusy(null) }
      }, [fail])

      useEffect(() => { void loadStores() }, [loadStores])
      useEffect(() => { setShown(PAGE); void loadDetail(key) }, [key, loadDetail])

      const act = useCallback(async (body, kind = 'change') => {
        setBusy(kind)
        setError(null)
        try {
          const data = await call({ ...body, key }, kind === 'check' ? 300_000 : 30_000)
          setDetail(data)
          void loadStores()
        } catch (err) { fail(err) } finally { setBusy(null) }
      }, [key, fail, loadStores])

      const locked = detail === null || detail.readOnly || detail.busy || busy !== null
      const notes = detail?.notes ?? []
      const loaded = useMemo(() => notes.filter((note) => note.loaded && matches(filter, note.text)), [notes, filter])
      const stored = useMemo(() => notes.filter((note) => !note.loaded && matches(filter, note.text)), [notes, filter])
      const globals = (detail?.globalLoaded ?? []).filter((note) => matches(filter, note.text))

      const checkLine = detail === null ? '' : detail.checkedAt === undefined ? tr('never') : `${tr('checked', moment(detail.checkedAt))}${detail.checkedStale ? ` · ${tr('stale')}` : ''}`
      return h('section', { className: 'dshMem', 'aria-label': tr('title'), 'aria-busy': busy !== null ? 'true' : 'false' },
        h('div', null, h('h2', { className: 'dshMemTitle' }, tr('title')), h('p', { className: 'dshMemSub' }, tr('subtitle'))),
        unavailable ? h('p', { className: 'dshMemText' }, tr('unavailable')) : null,
        stores === null ? null : h('div', { className: 'dshMemBar' },
          h('select', { className: 'dshMemSelect', value: key, onChange: (event) => setKey(event.target.value), 'aria-label': tr('pick') },
            stores.map((store) => h('option', { key: store.key, value: store.key, title: store.cwd }, storeOption(store, tr)))),
          h('input', { className: 'dshMemInput', type: 'search', placeholder: tr('filter'), value: filter, onChange: (event) => { setFilter(event.target.value); setShown(PAGE) }, 'aria-label': tr('filter') })),
        error === null ? null : h('p', { className: 'dshMemFailed', role: 'alert' }, tr('failed', error)),
        detail === null ? null : h(React.Fragment, null,
          h('div', { className: 'dshMemRow' },
            h('span', { className: 'dshMemMeta', title: detail.cwd }, [detail.cwd, tr('version', detail.version)].filter(Boolean).join(' · ')),
            detail.readOnly || !detail.canUndo ? null : h('button', { type: 'button', className: 'dshMemButton', disabled: locked, onClick: () => { void act({ op: 'undo' }) } }, tr('undo'))),
          detail.readOnly ? h('p', { className: 'dshMemHint' }, tr('readOnly')) : detail.busy ? h('p', { className: 'dshMemHint' }, tr('busy')) : null,
          h('div', { className: 'dshMemCard', 'data-warn': detail.conflicts.length > 0 ? 'true' : 'false' },
            h('div', { className: 'dshMemRow' },
              h('h3', { className: 'dshMemCardTitle' }, tr('conflicts.title')),
              h('span', { className: 'dshMemMeta' }, checkLine),
              detail.readOnly ? null : h('button', { type: 'button', className: 'dshMemButton', disabled: locked, onClick: () => { void act({ op: 'check' }, 'check') } }, busy === 'check' ? tr('checking') : tr('check'))),
            detail.conflicts.length === 0
              ? detail.checkedAt === undefined ? null : h('p', { className: 'dshMemHint' }, tr('conflicts.none'))
              : h(React.Fragment, null,
                h('p', { className: 'dshMemHint' }, tr('conflicts.hint')),
                detail.conflicts.map((pair) => h(Pair, { key: `${pair.a}|${pair.b}`, pair, tr, locked, act })))),
          (detail.autoSettled ?? []).length === 0 ? null : h('details', { className: 'dshMemCard', open: true },
            h('summary', null, tr('auto.title', detail.autoSettled.length)),
            h('p', { className: 'dshMemHint' }, tr('auto.hint')),
            h('ul', { className: 'dshMemList' }, detail.autoSettled.map((entry) => h('li', { key: `${entry.at}|${entry.removed}`, className: 'dshMemNote' },
              entry.why === '' ? null : h('p', { className: 'dshMemMeta' }, `${entry.why} · ${moment(entry.at)}`),
              h('p', { className: 'dshMemText' }, h('span', { className: 'dshMemTag' }, tr('auto.kept')), entry.keptText),
              h('p', { className: 'dshMemText', style: { color: 'var(--dsw-alias-label-tertiary)' } }, h('span', { className: 'dshMemTag' }, entry.removed.startsWith('g:') ? tr('auto.hidden') : tr('auto.removed')), entry.removedText),
              locked ? null : h('div', { className: 'dshMemRow' }, h('button', { type: 'button', className: 'dshMemLink', onClick: () => { void act({ op: 'restore', at: entry.at, removed: entry.removed }) } }, tr('auto.undo'))))))),
          h('div', { className: 'dshMemCard' },
            h('h3', { className: 'dshMemCardTitle' }, tr('loaded.title')),
            loaded.length === 0 ? h('p', { className: 'dshMemHint' }, tr('loaded.none')) : h('ul', { className: 'dshMemList' }, loaded.map((note) => h(NoteItem, { key: note.id, note, tr, locked, act })))),
          globals.length === 0 ? null : h('div', { className: 'dshMemCard' },
            h('h3', { className: 'dshMemCardTitle' }, tr('global.title')),
            h('ul', { className: 'dshMemList' }, globals.map((note) => h('li', { key: note.id, className: 'dshMemNote', 'data-hidden': note.hidden ? 'true' : 'false' },
              h('p', { className: 'dshMemText' }, note.text),
              note.hidden ? h('div', { className: 'dshMemRow' }, h('span', { className: 'dshMemMeta' }, tr('global.hidden')),
                locked ? null : h('button', { type: 'button', className: 'dshMemLink', onClick: () => { void act({ op: 'unhide', id: note.id }) } }, tr('loadAgain'))) : null)))),
          stored.length === 0 ? null : h('details', { className: 'dshMemCard', open: filter !== '' },
            h('summary', null, tr('stored.title', stored.length)),
            h('p', { className: 'dshMemHint' }, tr('stored.hint')),
            h('ul', { className: 'dshMemList' }, stored.slice(0, shown).map((note) => h(NoteItem, { key: note.id, note, tr, locked, act }))),
            stored.length > shown ? h('button', { type: 'button', className: 'dshMemButton', onClick: () => setShown((n) => n + PAGE) }, tr('more', Math.min(PAGE, stored.length - shown))) : null),
          detail.skills.length === 0 ? null : h('details', { className: 'dshMemCard' },
            h('summary', null, tr('skills.title', detail.skills.length)),
            h('ul', { className: 'dshMemList' }, detail.skills.map((skill) => h('li', { key: skill.name, className: 'dshMemNote' },
              h('p', { className: 'dshMemText' }, h('strong', null, skill.name)),
              h('p', { className: 'dshMemMeta' }, skill.description))))),
          detail.readOnly ? null : h('p', { className: 'dshMemHint' }, tr('undoHint'))))
    }

    function MemoryIcon({ size }) {
      const s = typeof size === 'number' ? size : 16
      return h('svg', { width: s, height: s, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M5.6 2.5a2.4 2.4 0 0 0-2.3 3 2.4 2.4 0 0 0-.4 4.3 2.4 2.4 0 0 0 3.3 3.2A1.7 1.7 0 0 0 8 13V3.3a1.7 1.7 0 0 0-2.4-.8zM10.4 2.5a2.4 2.4 0 0 1 2.3 3 2.4 2.4 0 0 1 .4 4.3 2.4 2.4 0 0 1-3.3 3.2A1.7 1.7 0 0 1 8 13', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function apply(ctx) {
      ctx.effect(() => installStyle(), 'dreaming: page styles')
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dreaming: dictionaries')
      const t = ctx.locale.bind(NS)
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: SECTION_ID,
        order: 64,
        label: () => t('nav'),
        locale: NS,
      }, MemorySection))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: SECTION_ID,
      }, MemoryIcon))
    }

    module.exports.apply = apply
    module.exports.inject = inject
    module.exports.dictionaries = dictionaries
    return module.exports
  },
})
