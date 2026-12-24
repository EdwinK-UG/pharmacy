import assert from 'node:assert/strict';
import test from 'node:test';
import { heavier, oldWebviewCss, withoutChoices } from './lib/old-webview-css.mjs';

const css = (text) => oldWebviewCss(text, 83);
const N = ':not(#\\#)';

test('a later layer still wins, and styles outside the layers beat them all', () => {
  const out = css(`@layer theme, base, components, utilities;
    @layer base { [type='search'] { color: red } }
    @layer utilities { .p-2 { padding: 2px } }
    .card { padding: 9px }`);
  assert.doesNotMatch(out, /@layer/);
  assert.ok(out.includes(`[type=search]${N}{`));
  assert.ok(out.includes(`.p-2${N.repeat(3)}{`));
  assert.ok(out.includes(`.card${N.repeat(5)}{`));
});

test('important styles keep the opposite order', () => {
  const out = css(`@layer base { [hidden] { display: none !important } }
    @layer utilities { .x { color: red !important; margin: 1px } }`);
  assert.ok(out.includes(`[hidden]${N.repeat(4)}{display:none!important}`));
  assert.ok(out.includes(`.x${N.repeat(3)}{margin:1px}`));
  assert.ok(out.includes(`.x${N.repeat(2)}{color:red!important}`));
});

test('the weight goes before a pseudo-element, on the last part only', () => {
  assert.equal(heavier('.a > b:hover::before', 1), `.a > b:hover${N}::before`);
  assert.equal(heavier('::placeholder', 1), `${N}::placeholder`);
  assert.equal(heavier('a:after', 2), `a${N}${N}:after`);
  assert.equal(heavier('.md\\:x:is(.a > .b, .c)', 1), `.md\\:x:is(.a > .b, .c)${N}`);
  // Tailwind's space-y stays lighter than any other utility.
  assert.equal(
    heavier(':where(.space-y-4>:not(:last-child))', 3),
    `.space-y-4>:not(:last-child)${N}${N}`,
  );
});

test('newer values get an older one in front of them', () => {
  const out = css(`.a { max-height: 90dvh; color: oklch(50% .1 20); inset: calc(var(--s) * 0) }
    .b { translate: var(--x) var(--y) } .c { rotate: 90deg }
    @container (max-width: 499px) { .d { display: none } }`);
  assert.match(out, /max-height:90vh;max-height:90dvh/);
  assert.match(out, /color:#[0-9a-f]{6};/);
  assert.match(out, /top:calc\(var\(--s\) \* 0\);right:.*bottom:.*left:/);
  assert.match(
    out,
    /@supports not \(translate:none\)\{\.b[^{]*\{transform:translate\(var\(--x\),var\(--y\)\)\}\}/,
  );
  assert.match(out, /@supports not \(rotate:none\)\{\.c[^{]*\{transform:rotate\(90deg\)\}\}/);
  assert.match(
    out,
    /@supports not \(container-type:inline-size\)\{@media \(max-width:499px\)\{\.d[^{]*\{display:none\}\}\}/,
  );
});

test('a height with a variable keeps its limit where dvh is not known', () => {
  const out = css('.m { max-height: calc(100dvh - var(--strip)); overflow: auto }');
  assert.match(out, /\.m[^{]*\{max-height:calc\(100vh - var\(--strip\)\);overflow:auto\}/);
  assert.match(
    out,
    /@supports \(height:1dvh\)\{\.m[^{]*\{max-height:calc\(100dvh - var\(--strip\)\)\}\}/,
  );
});

test('a choice of selectors is written out, because an older WebView drops the whole rule', () => {
  assert.deepEqual(withoutChoices(':is(.a, .b li)[data-tier=x] i'), [
    '.a[data-tier=x] i',
    '.b li[data-tier=x] i',
  ]);
  assert.deepEqual(withoutChoices(':where(select:is([multiple],[size])) option'), [
    'select[multiple] option',
    'select[size] option',
  ]);
  assert.deepEqual(withoutChoices('.bg-\\[var\\(--x\\,1\\)\\]:hover'), [
    '.bg-\\[var\\(--x\\,1\\)\\]:hover',
  ]);
  for (const hard of ['.a:is(b,.c)', '.a:is(.b .c)', '.a:not(:is(.b,.c))', '.a:not(.b,.c)'])
    assert.throws(() => withoutChoices(hard), /Write this selector out/);
  // One selector it does not know must not take the others with it.
  const out = css('.v button:is(:hover, :focus-visible) { color: red }');
  assert.match(
    out,
    /\.v button:hover[^,{]*\{color:red\}\s*\.v button:focus-visible[^,{]*\{color:red\}/,
  );
});

test('start and end sides become left and right', () => {
  const out = css(`.a { padding-inline: 1px 2px; border-start-end-radius: 0 }
    .b { border-inline: 1px solid red; inset: 1px var(--y) 3px }`);
  assert.match(out, /padding-left:1px;padding-right:2px/);
  assert.match(out, /border-top-right-radius:0/);
  assert.match(out, /border-left:1px solid red;border-right:1px solid red/);
  assert.match(out, /top:1px;right:var\(--y\);bottom:3px;left:var\(--y\)/);
  assert.doesNotMatch(out, /-inline|-start|-end-|inset/);
});

test('a width range is written out for the fallback', () => {
  const out = css('@container (360px <= width <= 499px) { .d { width: 1px } }');
  assert.match(out, /@media \(min-width:360px\) and \(max-width:499px\)\{/);
});

test('animations are left alone, and an unknown layer stops the build', () => {
  assert.match(
    css('@keyframes spin { to { rotate: 1turn } }'),
    /to\{rotate:360deg\}|to\{rotate:1turn\}/,
  );
  assert.throws(() => css('@layer extra { a { color: red } }'), /Unknown cascade layer: extra/);
});
