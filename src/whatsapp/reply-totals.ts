// Puts right the total of a priced list the agent wrote (2026-11-29). The
// model adds up in its head and sometimes drops a line: with short replies on,
// "2 × Chicken Burger: 600 Tk, 1 × Coke: 60 Tk, 1 × French Fries: 120 Tk,
// Delivery: 60 Tk, Total: 780 Tk" went to a customer and into the order. Code
// adds up better, so a reply whose list items each end in one price, followed
// by a total line, gets the sum of those items as its total. Anything it
// can't read with certainty is left exactly as it was.

const BANGLA_DIGITS = '০১২৩৪৫৬৭৮৯';
const CURRENCY = String.raw`(?:tk|taka|bdt|৳|টাকা|rs\.?|inr|₹)`;
// A number as written: 1,800 or ১৮০০ or 2600.
const AMOUNT = String.raw`([0-9০-৯][0-9০-৯,]*)`;

// A list item ending in one price: "- 2 × Chicken Burger: 600 Tk".
const ITEM = new RegExp(
  String.raw`^\s*(?:[-*•]|\d+[.)])\s+(.+?)[:=–-]\s*\*{0,2}\s*${AMOUNT}\s*${CURRENCY}\.?\s*\*{0,2}\s*$`,
  'i',
);
// The total line: "- *Total: 780 Tk*", "মোট: ৫৩০ টাকা".
const TOTAL = new RegExp(
  String.raw`^(\s*(?:[-*•]\s+)?\*{0,2}\s*(?:grand total|total|সর্বমোট|মোট)\s*[:=]?\s*\*{0,2}\s*)${AMOUNT}(\s*${CURRENCY}.*)$`,
  'i',
);
// A line that is part of the sum already ("Subtotal: 660 Tk").
const SUBTOTAL = /sub-?total|সাবটোটাল/i;

const toNumber = (text: string) =>
  Number(
    [...text.replace(/,/g, '')]
      .map((ch) => {
        const i = BANGLA_DIGITS.indexOf(ch);
        return i >= 0 ? String(i) : ch;
      })
      .join(''),
  );

// The number written the way the total was: Bangla digits and thousands
// commas kept when the reply used them.
function written(value: number, like: string) {
  let text = String(value);
  if (like.includes(',') && value >= 1000) {
    text = value.toLocaleString('en-US');
  }
  return /[০-৯]/.test(like)
    ? [...text].map((ch) => (/\d/.test(ch) ? BANGLA_DIGITS[+ch] : ch)).join('')
    : text;
}

export function withRightTotals(reply: string): string {
  const lines = reply.split('\n');
  let items: number[] = [];
  let changed = false;
  for (const [i, line] of lines.entries()) {
    const total = TOTAL.exec(line);
    if (total && !SUBTOTAL.test(line)) {
      const stated = toNumber(total[2]);
      const sum = items.reduce((a, b) => a + b, 0);
      // Two items at least, each read: a total of one line is that line.
      if (items.length >= 2 && Number.isFinite(sum) && sum !== stated) {
        lines[i] = `${total[1]}${written(sum, total[2])}${total[3]}`;
        changed = true;
      }
      items = [];
      continue;
    }
    const item = ITEM.exec(line);
    if (item && !SUBTOTAL.test(line)) {
      items.push(toNumber(item[2]));
    } else if (line.trim()) {
      // Anything else between the items and the total means the list isn't
      // one plain sum.
      items = [];
    }
  }
  return changed ? lines.join('\n') : reply;
}
