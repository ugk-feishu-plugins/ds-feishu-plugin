/**
 * A minimal React stand-in that actually invokes function components and keeps
 * per-component state across renders, so the browser half of this plugin can be
 * exercised without a DOM.
 *
 * It supports exactly what `client.js` uses: function components, `Fragment`,
 * `createElement`, `useState`, `useCallback`, `useEffect` (collected, not run),
 * `useMemo`, and `createPortal`. State is keyed by component identity plus hook
 * order, which is enough for a single component instance across renders.
 */

/**
 * Create one harness.
 * @param {object} [options] - harness options.
 * @param {boolean} [options.openPanel] - force the panel's `open` state to true.
 * @param {'zh'|'en'} [options.language] - dictionary the fake `t` seat reads.
 * @param {object} [options.fetchPayload] - JSON body every fetch resolves to.
 */
function createHarness({ openPanel = false, language = 'zh', fetchPayload = null } = {}) {
  const effects = []
  const portals = []
  const fetchCalls = []

  /**
   * The dictionaries the plugin registers, captured from its
   * `ctx.locale.register(NS, { zh, en })` call.
   */
  const dictionaries = {}

  /**
   * A `t` seat that behaves like the host's: it looks the key up in the active
   * language, falls back to English, then to the key itself, and expands
   * `{name}` placeholders.
   *
   * @param {string} key - dictionary key.
   * @param {Record<string, unknown>} [params] - placeholder values.
   * @returns {string} translated text.
   */
  const translate = (key, params) => {
    const table = dictionaries[language] ?? dictionaries.en ?? {}
    const fallback = dictionaries.en ?? {}
    const template = table[key] ?? fallback[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name) => (
      name in params ? String(params[name]) : match
    ))
  }

  /** Persistent state per component instance, in hook order. */
  const stateStore = new Map()
  let componentKey = null
  let hookIndex = 0
  let instanceCounter = 0

  const React = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter(
          child => child !== null && child !== undefined && child !== false,
        ),
      }
    },
    useState(initial) {
      const key = componentKey ?? 'root'
      const index = hookIndex
      hookIndex += 1
      const storeKey = `${key}:${index}`
      if (!stateStore.has(storeKey)) {
        // The panel's first hook is `open`; the harness decides its start value.
        const isOpenHook = index === 0 && (key === 'FeishuPanel' || key === 'root')
        stateStore.set(storeKey, isOpenHook ? openPanel : (typeof initial === 'function' ? initial() : initial))
      }
      const setter = (next) => {
        const current = stateStore.get(storeKey)
        stateStore.set(storeKey, typeof next === 'function' ? next(current) : next)
      }
      return [stateStore.get(storeKey), setter]
    },
    useCallback(fn) { return fn },
    useEffect(fn) { effects.push(fn) },
    useMemo(fn) { return fn() },
  }

  const ReactDOM = {
    createPortal(node, target) {
      portals.push({ node, target })
      return { type: Symbol.for('react.portal'), props: {}, children: [node] }
    },
  }

  /**
   * Walk a tree, invoking function components with persistent per-instance state.
   * @param {unknown} node - element tree.
   * @param {object[]} [out] - accumulator of host elements.
   */
  const walk = (node, out = []) => {
    if (Array.isArray(node)) { for (const child of node) walk(child, out); return out }
    if (node === null || node === undefined || typeof node === 'boolean') return out
    if (typeof node === 'string' || typeof node === 'number') { out.push({ text: String(node) }); return out }
    if (typeof node.type === 'function') {
      const name = node.type.name || `anon${++instanceCounter}`
      const savedKey = componentKey
      const savedIndex = hookIndex
      componentKey = name
      hookIndex = 0
      let rendered
      try {
        rendered = node.type({ ...node.props, children: node.children })
      } finally {
        componentKey = savedKey
        hookIndex = savedIndex
      }
      return walk(rendered, out)
    }
    out.push({ type: node.type, props: node.props })
    for (const child of node.children ?? []) walk(child, out)
    return out
  }

  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, init })
    return {
      ok: true,
      status: 200,
      json: async () => fetchPayload ?? {
        ok: true,
        status: {
          sessionId: 'sess-1',
          configured: false,
          enabled: false,
          state: 'stopped',
          pairing: null,
          binding: null,
          counts: { received: 0, accepted: 0, filtered: 0, errors: 0 },
          filterReasons: {},
          jobs: { total: 0, pending: 0, replied: 0 },
          failed: [],
          lastError: null,
        },
      },
    }
  }

  const globalWindow = {
    __ModuleLoader__: { load(definition) { this.definition = definition } },
    addEventListener(type, fn) { globalWindow.listeners.push({ type, fn }) },
    removeEventListener() {},
    listeners: [],
    confirm: () => true,
  }

  const sandbox = {
    window: globalWindow,
    document: { body: { nodeType: 1, name: 'BODY' } },
    fetch: fetchImpl,
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    React,
    ReactDOM,
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : undefined),
  }

  return {
    sandbox,
    React,
    ReactDOM,
    portals,
    effects,
    fetchCalls,
    globalWindow,
    stateStore,
    walk,
    /** The dictionaries the plugin registered, keyed by language. */
    dictionaries,
    /** The fake translate seat, for direct assertions. */
    translate,
    get definition() { return globalWindow.__ModuleLoader__.definition },
    /**
     * Run every collected effect and let their promises settle.
     * @returns {Promise<void>} after the effects settle.
     */
    async runEffects() {
      const pending = [...effects]
      effects.length = 0
      for (const effect of pending) {
        const cleanup = await effect()
        if (typeof cleanup === 'function') effects.push(cleanup)
      }
      await new Promise(resolve => setImmediate(resolve))
    },
  }
}

export { createHarness }
