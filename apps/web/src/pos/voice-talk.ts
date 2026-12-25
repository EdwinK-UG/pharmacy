/**
 * What people say around an order: greetings, requests, prices, how to take the medicine, and
 * corrections. None of it is a medicine, so it must not become a row or take a strength from one.
 */
export const numbers =
  'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(
    ' ',
  );
const word = `(?:${numbers.join('|')}|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)`;
const amount = `(?:\\d[\\d,.]*\\d|\\d|${word}(?:[\\s-]+(?:and\\s+)?${word})*)`;
const unit =
  '(?:tab(?:let)?|cap(?:sule)?|pill|spoon|teaspoon|spoonful|puff|drop|sachet|dose|m(?:illi)?l(?:itre)?)s?';
const often =
  '(?:(?:once|twice|thrice|(?:' +
  amount +
  ')\\s+times)(?:\\s+(?:(?:a|per|every|each)\\s+)?(?:day|daily|week|weekly|night))?|daily|every\\s+(?:day|night|morning|evening|' +
  amount +
  '\\s+hours?)|(?:at|before|after)\\s+(?:night|bedtime|meals?|food)|in\\s+the\\s+(?:morning|evening)(?:\\s+and\\s+(?:evening|night))?)';
const period = `(?:for\\s+|x\\s*|×\\s*)${amount}\\s*(?:days?|weeks?|months?|nights?)`;
const them = '(?:me|us|him|her|them|the\\s+(?:customer|patient|client))';
const who =
  '(?:i|we|he|she|they|you|(?:the|this|a|my)\\s+(?:customer|patient|client|lady|man|woman|mother|father|child))';
const wants =
  "(?:want|wants|wanted|need|needs|needed|(?:would|'d|will)\\s+(?:like|have|take|need)|am\\s+looking\\s+for|is\\s+looking\\s+for|is\\s+asking\\s+for|asked\\s+for|asks\\s+for|will\\s+take)";
const pause = '(?=\\s*(?:[,.;:!?]|$))';
const talk = [
  // The reader's own notes on sounds.
  '[(\\[*♪][a-z ]*(?:ing|music|noise|silence|applause|laughter|sounds?|audio|blank)[a-z ]*[)\\]*♪]',
  `(?<!of\\s)(?:good\\s+(?:morning|afternoon|evening|day)|hello|hi|hey)(?:\\s+(?:sir|madam|doctor|musawo|there))?${pause}`,
  'how\\s+are\\s+you(?:\\s+(?:today|doing))*',
  '(?:okay\\s+)?thank(?:s|\\s+you)(?:\\s+(?:very|so)\\s+much)?',
  '(?:please\\s+)?come\\s+again',
  `(?:you\\s+are\\s+)?welcome${pause}`,
  `(?:good\\s*)?bye(?:[\\s-]*bye)?${pause}`,
  'please|kindly',
  'u+h*m+|u+h+|er+m+|h+m+',
  `(?:okay|ok|alright|yes|yeah|so|well|right|and)${pause}`,
  `(?:(?:can|could|may|let)\\s+)?(?:i|we|you|me)\\s+(?:please\\s+)?(?:have|get|buy|give\\s+${them}|add|sell\\s+${them})`,
  `(?:give|get|bring|sell)\\s+${them}|(?:please|kindly|and|also|then)\\s+(?:add|give|get)`,
  `${who}\\s+(?:also\\s+)?${wants}(?:\\s+to\\s+(?:buy|have|get|take))?`,
  '(?:do\\s+you|have\\s+you|do\\s+we)\\s+(?:have|got|sell|stock)(?:\\s+any)?',
  '(?:how\\s+much|what)\\s+(?:is|are|does|for)(?:\\s+(?:the\\s+)?(?:price|cost)\\s+(?:of|for))?',
  // How to take it, which is no count of what is sold.
  `(?:take\\s+)?(?:(?:${amount}|half|an?)\\s+${unit}\\s*,?\\s+)?${often}(?:\\s*,?\\s*${period})?`,
  `(?:take\\s+)?${amount}\\s*(?:x|×|by|times|b(?=\\d))\\s*${amount}(?!\\s*(?:mg|mcg|ml|g|%|milli|micro|gram|percent|tab|cap|strip))(?:\\s*,?\\s*(?:${period}|daily|(?:a|per)\\s+day))?`,
  period,
  // What it costs.
  `(?:(?:at|for|costs?|its?)\\s+)?(?:(?:ugx|shs?)\\.?\\s*${amount}|${amount}\\s*(?:shillings?|ugx|shs?|bob|/=))(?:\\s+(?:each|only|per\\s+${unit}))?`,
  `(?:at|for|costs?)\\s+${amount}\\s+each`,
];
const fix = [
  `(?:no\\s*,?\\s*)?(?:(?:sorry|actually|wait)\\s*,?\\s*)?make\\s+(?:it|that|them)\\s+(?:${amount}|tree|to|too|for)(?:\\s+${unit}|\\s+strips?|\\s+bottles?)?`,
  `(?:s[ao]rr?[iy]e?|correction|i\\s+mean|i\\s+meant)(?![a-z])`,
  '(?:please\\s+)?(?:cancel|remove|delete|forget|leave|scratch)\\s+(?:that|it|this|the\\s+last(?:\\s+one)?)(?:\\s+one)?',
  `(?<=[,.;!?]\\s*)(?:no|wait|actually)(?=\\s*[,.;!?])`,
];
// Words that lead on to the next order. Only at its start, since Plus can end a name.
const lead =
  /^(?:(?:and|then|also|next|again|another|lastly|finally|after\s+that|(?:the\s+)?same\s+(?:for|of|with|goes\s+for))(?:[\s,]+|$))+/i;
const only = /^(?:plus|minus|each|all|only|of|a|an|the|some)$/i;
// Someone or something the order is for, after everything else.
const rest = /^(?:for|at|from|because|that|this|it|is|its|it's|on|with)\s/i;
const whole = (list: string[]) =>
  new RegExp(`(?<![a-z0-9])(?:${list.map((x) => `(?:${x})`).join('|')})(?![a-z0-9])`, 'gi');
const talking = whole(talk),
  fixing = whole(fix);
export type Aside = { from: number; to: number; fix: boolean };
const numeral = `(\\d{1,3}|${numbers.join('|')}|tree|too?|for)`;
const newCount = new RegExp(`make\\s+(?:it|that|them)\\s+${numeral}(?:\\s+([a-z]+))?\\s*$`, 'i');
const bareCount = new RegExp(`^[\\s,.;:]*${numeral}(?=\\s*(?:[,.;!?]|$))`, 'i');
const taken = /(?:cancel|remove|delete|forget|scratch)\s+(?:that|it|this|the\s+last)/i;
const count = (word = '') => {
  const w = word.toLowerCase();
  const n = Number(w) || numbers.indexOf(w) + 1;
  return n || ({ tree: 3, to: 2, too: 2, for: 4 } as Record<string, number>)[w] || 0;
};
/**
 * What a correction asks for: the order is taken back, or has another count. "No, make it three"
 * names the count itself and "no, three" is followed by it.
 */
export function correction(said: string, after: string) {
  if (taken.test(said)) return { cancelled: true };
  const [, inside, unit = ''] = newCount.exec(said) ?? [];
  if (inside) return { qty: count(inside), unit };
  if (/make/i.test(said)) return {};
  return { qty: count(bareCount.exec(after)?.[1]) };
}
/** The parts of a reading that are not orders, in the order spoken. */
export function asides(text: string): Aside[] {
  const out: Aside[] = [];
  for (const [list, isFix] of [
    [fixing, true],
    [talking, false],
  ] as const)
    for (const m of text.matchAll(list)) {
      const from = m.index,
        to = from + m[0].length;
      if (!out.some((a) => from < a.to && to > a.from)) out.push({ from, to, fix: isFix });
    }
  return out.sort((a, b) => a.from - b.from);
}
/**
 * How many letters at the start of a name only lead on to it, or all of them. Nobody starts a
 * recording with "next", so there "Next yum" is a name that was misheard.
 */
export const leading = (part: string, first: boolean) =>
  first && /^next\s+[a-z]/i.test(part)
    ? 0
    : only.test(part.replace(/[^a-z]+$/i, ''))
      ? part.length
      : (lead.exec(part)?.[0].length ?? 0);
/** Words after a complete order that say who it is for. */
export const afterwards = (part: string) => rest.test(part);
