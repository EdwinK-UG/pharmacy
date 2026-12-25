import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { PhoneVoiceSetup } from './PhoneVoiceSetup.js';

const draw = (on: boolean) =>
  renderToStaticMarkup(
    <PhoneVoiceSetup on={on} onChange={() => undefined} onClose={() => undefined} />,
  );

it('says that it is off, what it does with recordings, and offers to turn it on', () => {
  const text = draw(false);
  expect(text).toContain('Voice sale is off.');
  expect(text).toContain('never leave this phone');
  expect(text).toContain('Turn on');
  expect(text).not.toContain('Turn off');
});

it('can be turned off again', () => {
  expect(draw(true)).toContain('Voice sale is on.');
  expect(draw(true)).toContain('Turn off');
});
