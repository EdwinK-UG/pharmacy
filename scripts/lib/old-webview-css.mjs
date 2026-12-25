import { Features, transform } from 'lightningcss';
import postcss from 'postcss';

/**
 * The Android app's stylesheet, for phones whose Android System WebView is a few years old.
 *
 * Tailwind 4 writes CSS for Chrome 111 and newer: cascade layers (Chrome 99), `oklch()` colours (111),
 * `dvh` (108), container queries (105) and the separate `translate` and `rotate` properties (104). An
 * older WebView skips what it does not know, and with the layers it skips nearly every style. This
 * rewrites the finished stylesheet with the same meaning in older CSS. It runs in the Android build
 * only (apps/web/vite.config.ts): the Windows and Chrome builds keep the file as Tailwind wrote it.
 *
 * Layers become specificity. `:not(#\#)` matches everything and adds one id to a selector's weight, so
 * a later layer still beats an earlier one whatever the selectors are, and styles outside any layer
 * beat them all. Important declarations go the other way round, as the cascade says.
 */

/** Weight of each layer. A selector that is one `:where()` weighs nothing, so it sits one lower. */
const LAYERS = { properties: 0, theme: 0, base: 1, components: 1, utilities: 3 };
const UNLAYERED = 5;
const ID = ':not(#\\#)';

/** Splits a selector at its last combinator, and the last part at its first pseudo-element. */
function lastCompound(selector) {
  let depth = 0;
  let start = 0;
  let pseudo = -1;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (c === '\\') i++;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (depth > 0) continue;
    else if (/[\s>+~]/.test(c)) {
      start = i + 1;
      pseudo = -1;
    } else if (
      c === ':' &&
      pseudo < 0 &&
      /^(?:::|:(?:before|after|first-line|first-letter)\b)/.test(selector.slice(i))
    ) {
      pseudo = i;
      i++;
    }
  }
  return { start, end: pseudo < 0 ? selector.length : pseudo };
}

export function heavier(selector, weight) {
  // A bare `:where(x)` (Tailwind's space-y and divide-y) needs Chrome 88: written out as `x`.
  const where = /^:where\((.*)\)$/s.exec(selector);
  if (where && !/,/.test(where[1]) && lastCompound(selector).start === 0) {
    return heavier(where[1], Math.max(0, weight - 1));
  }
  const { end } = lastCompound(selector);
  return selector.slice(0, end) + ID.repeat(weight) + selector.slice(end);
}

function layerOf(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === 'atrule' && p.name === 'layer') {
      if (!(p.params in LAYERS)) throw new Error(`Unknown cascade layer: ${p.params}`);
      return LAYERS[p.params];
    }
  }
  return UNLAYERED;
}

function flattenLayers(root) {
  root.walkRules((rule) => {
    if (rule.parent.type === 'atrule' && /keyframes$/.test(rule.parent.name)) return;
    const layer = layerOf(rule);
    // There is no shadow page here, and `:host:not()` would make the whole rule invalid.
    const selectors = rule.selectors.filter((s) => s !== ':host');
    const important = rule.nodes.filter((d) => d.type === 'decl' && d.important);
    if (important.length > 0 && important.length < rule.nodes.length) {
      const own = rule.cloneBefore();
      own.selectors = selectors.map((s) => heavier(s, layer));
      own.each((d) => void (d.important && d.remove()));
      rule.each((d) => void (!d.important && d.remove()));
    }
    const weight = important.length > 0 ? UNLAYERED - layer : layer;
    rule.selectors = selectors.map((s) => heavier(s, weight));
  });
  root.walkAtRules('layer', (at) => {
    // Tailwind's starting values, for browsers without `@property` (before Chrome 85). Where it is
    // known, fifty properties on every element are wasted work.
    if (at.params === 'properties') {
      at.walkAtRules('supports', (s) => void (s.params = 'not (aspect-ratio:1)'));
    }
    if (at.nodes) at.replaceWith(at.nodes);
    else at.remove();
  });
}

/**
 * Sides named by the direction of writing, and `inset` (Chrome 87 to 89). Nothing here is written
 * right to left, so start is left and end is right.
 */
const SIDES = {
  inset: ['top', 'right', 'bottom', 'left'],
  'inset-inline': ['left', 'right'],
  'inset-block': ['top', 'bottom'],
  'padding-inline': ['padding-left', 'padding-right'],
  'padding-block': ['padding-top', 'padding-bottom'],
  'margin-inline': ['margin-left', 'margin-right'],
  'margin-block': ['margin-top', 'margin-bottom'],
  'border-inline': ['border-left', 'border-right'],
  'border-block': ['border-top', 'border-bottom'],
  'border-start-start-radius': ['border-top-left-radius'],
  'border-start-end-radius': ['border-top-right-radius'],
  'border-end-start-radius': ['border-bottom-left-radius'],
  'border-end-end-radius': ['border-bottom-right-radius'],
};

/** `(360px<=width<=499px)` in the words every version knows (ranges are Chrome 104). */
const plainWidths = (condition) =>
  condition
    .replace(/\((\w+)<=width<=(\w+)\)/g, '(min-width:$1) and (max-width:$2)')
    .replace(/\(width<=(\w+)\)/g, '(max-width:$1)')
    .replace(/\(width>=(\w+)\)/g, '(min-width:$1)');

const DVH = '(height:1dvh)';
const supportsNot = (what, nodes) =>
  postcss.atRule({ name: 'supports', params: `not (${what})`, nodes });

/** Splits a list at its commas, but not inside brackets or strings. */
function splitList(text) {
  const parts = [''];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === ',' && depth === 0) {
      parts.push('');
      continue;
    }
    if (c === '(' || c === '[') depth++;
    if (c === ')' || c === ']') depth--;
    parts[parts.length - 1] += c === '\\' ? c + text[++i] : c;
  }
  return parts.map((p) => p.trim());
}

/**
 * `:is(a, b)` and `:where(a, b)` need Chrome 88: an older WebView drops the whole rule. Written out
 * as one selector for each choice. The weights may differ a little from the original, but only within
 * one layer: the ids of `heavier` decide between layers.
 */
export function withoutChoices(selector) {
  let depth = 0;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (c === '\\') i++;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ':' && depth === 0) {
      const name = /^:(?:is|where)\(/.exec(selector.slice(i))?.[0];
      if (!name) continue;
      let end = i + name.length;
      for (let open = 1; open > 0; end++) {
        if (selector[end] === '\\') end++;
        else if (selector[end] === '(') open++;
        else if (selector[end] === ')') open--;
      }
      const before = selector.slice(0, i);
      const joined = before !== '' && !/[\s>+~]$/.test(before);
      return splitList(selector.slice(i + name.length, end - 1)).flatMap((choice) => {
        if (joined && (lastCompound(choice).start > 0 || /^[a-z*]/i.test(choice))) {
          throw new Error(`Write this selector out for older WebViews: ${selector}`);
        }
        return withoutChoices(before + choice + selector.slice(end));
      });
    }
  }
  // `:has()` is newer still. It is in the rules for the browser's own print dialog, which a phone
  // app does not have, so what stands next to it there does not matter.
  if (/:(?:is|where)\(|:not\([^()]*,/.test(selector) && !selector.includes(':has(')) {
    throw new Error(`Write this selector out for older WebViews: ${selector}`);
  }
  return [selector];
}

/** Chrome 86 and 105. One of these in a list makes an older WebView drop the others with it. */
const NEWER = /:focus-visible|:has\(/;

function plainSelectors(root) {
  root.walkRules((rule) => {
    if (rule.parent.type === 'atrule' && /keyframes$/.test(rule.parent.name)) return;
    const all = rule.selectors.flatMap(withoutChoices);
    const newer = all.filter((s) => NEWER.test(s));
    if (newer.length > 0 && newer.length < all.length) {
      rule.cloneBefore().selectors = all.filter((s) => !NEWER.test(s));
      rule.selectors = newer;
    } else rule.selectors = all;
  });
}

function addFallbacks(root) {
  // A phone's screen is as wide as the row that asks, so the screen's width answers for it.
  root.walkAtRules('container', (at) => {
    const params = plainWidths(at.params);
    if (/[<>=]/.test(params)) throw new Error(`Container condition without a fallback: ${params}`);
    const media = postcss.atRule({
      name: 'media',
      params,
      nodes: at.nodes.map((n) => n.clone()),
    });
    at.after(supportsNot('container-type:inline-size', [media]));
  });
  root.walkDecls(/^(?:translate|rotate)$/, (d) => {
    if (d.parent.type !== 'rule' || /keyframes$/.test(d.parent.parent?.name ?? '')) return;
    const value = d.prop === 'rotate' ? d.value : postcss.list.space(d.value).join(',');
    const rule = d.parent.clone({ nodes: [] });
    rule.append({ prop: 'transform', value: `${d.prop}(${value})` });
    d.parent.after(supportsNot(`${d.prop}:none`, [rule]));
  });
  root.walkDecls((d) => {
    if (/\ddvh\b/.test(d.value) && d.parent.parent?.params !== DVH) {
      const vh = d.value.replace(/(\d)dvh\b/g, '$1vh');
      // With a `var()` in it, an older WebView finds out too late that it cannot use the value, and
      // has thrown the line before it away by then.
      if (d.value.includes('var(')) {
        const rule = d.parent.clone({ nodes: [] });
        rule.append(d.clone());
        d.parent.after(postcss.atRule({ name: 'supports', params: DVH, nodes: [rule] }));
        d.value = vh;
      } else d.cloneBefore({ value: vh });
    }
    if (Object.hasOwn(SIDES, d.prop)) {
      const sides = SIDES[d.prop];
      const v = d.prop.startsWith('border-') ? [d.value] : postcss.list.space(d.value);
      sides.forEach((prop, i) => d.cloneBefore({ prop, value: v[i] ?? v[i - 2] ?? v[0] }));
      d.remove();
    }
  });
}

/** `css` for a WebView as old as Chrome `chrome`. */
export function oldWebviewCss(css, chrome) {
  const root = postcss.parse(css);
  flattenLayers(root);
  const lowered = transform({
    filename: 'app.css',
    code: Buffer.from(root.toString()),
    minify: true,
    targets: { chrome: chrome << 16 },
    // `:-webkit-any()`, the older `:is()`, weighs differently: `withoutChoices` writes it out.
    // Its version of the start and end sides tells languages apart; SIDES above does not need to.
    exclude: Features.IsSelector | Features.LogicalProperties,
  }).code.toString();
  const out = postcss.parse(lowered);
  plainSelectors(out);
  addFallbacks(out);
  // `inert` (Chrome 102) keeps a locked till's screens out of reach. Where the WebView does not know
  // it, src/old-webview.ts sets this class and what is behind the lock screen is hidden instead.
  return out.toString() + '.no-inert [inert]{visibility:hidden!important}';
}
