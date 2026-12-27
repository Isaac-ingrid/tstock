import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const swc = require('../node_modules/next/dist/build/swc');

export function createReactComponentHarness(jsxRelPath, stubModules = {}, { entry = 'default', globals = {}, onUpdate } = {}) {
  const fullPath = path.resolve(fileURLToPath(new URL('../', import.meta.url)), jsxRelPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const transformed = swc.transformSync(src, {
    filename: path.basename(fullPath),
    jsc: { parser: { syntax: 'ecmascript', jsx: true }, transform: { react: { runtime: 'classic' } } },
    module: { type: 'commonjs' },
  });

  const hooks = [];
  let hookIdx = 0;
  let pendingEffects = [];
  let currentProps = null;
  let Component = null;
  let lastTree = null;

  const reactStub = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children } };
    },
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const idx = hookIdx++;
      if (!(idx in hooks)) {
        hooks[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (valOrFn) => {
        const nextVal = typeof valOrFn === 'function' ? valOrFn(hooks[idx]) : valOrFn;
        hooks[idx] = nextVal;
        onUpdate?.(nextVal);
      };
      return [hooks[idx], setState];
    },
    useRef(initial) {
      const idx = hookIdx++;
      if (!(idx in hooks)) {
        hooks[idx] = { current: initial };
      }
      return hooks[idx];
    },
    useMemo(factory, deps) {
      const idx = hookIdx++;
      const prev = hooks[idx];
      if (!prev || !deps || !prev.deps || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        const value = factory();
        hooks[idx] = { value, deps: deps ? [...deps] : null };
      }
      return hooks[idx].value;
    },
    useCallback(fn, deps) {
      return reactStub.useMemo(() => fn, deps);
    },
    useLayoutEffect(effect, deps) { reactStub.useEffect(effect, deps); },
    useEffect(effect, deps) {
      const idx = hookIdx++;
      const prev = hooks[idx];
      const changed = !prev || !deps || !prev.deps || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        pendingEffects.push({ idx, effect, deps: deps ? [...deps] : null });
      }
    },
  };

  const exportsObj = {};
  const moduleObj = { exports: exportsObj };
  const sandboxRequire = (id) => {
    if (id === 'react') return reactStub;
    if (id in stubModules) return stubModules[id];
    throw new Error(`Unexpected import in harness: ${id}`);
  };
  vm.runInNewContext(transformed.code, {
    require: sandboxRequire,
    module: moduleObj,
    exports: exportsObj,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    Date,
    Math,
    JSON,
    String,
    Number,
    Array,
    Object,
    Boolean,
    document: { hidden: false },
    queueMicrotask,
    ...globals,
  });
  Component = moduleObj.exports[entry] || moduleObj.exports;

  function commitRender(props = currentProps) {
    currentProps = props;
    hookIdx = 0;
    pendingEffects = [];
    lastTree = Array.isArray(props) ? Component(...props) : Component(props);
    const toRun = pendingEffects;
    pendingEffects = [];
    for (const item of toRun) {
      const prev = hooks[item.idx];
      if (prev && typeof prev.cleanup === 'function') prev.cleanup();
      const cleanup = item.effect();
      hooks[item.idx] = { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
    }
    return lastTree;
  }

  function unmount() {
    for (const h of hooks) {
      if (h && typeof h.cleanup === 'function') h.cleanup();
    }
  }

  return { render: commitRender, unmount, getLastTree: () => lastTree };
}
