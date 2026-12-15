import { withRightTotals } from './reply-totals';

describe('putting right the total of a priced list', () => {
  it('fixes a total that dropped a line', () => {
    const reply = [
      'Updated order:',
      '',
      '- 2 × Chicken Burger: 600 Tk',
      '- 1 × Coke: 60 Tk',
      '- 1 × French Fries: 120 Tk',
      '- Delivery: 60 Tk',
      '- *Total: 780 Tk*',
      '',
      'Shall I update order #1001?',
    ].join('\n');
    expect(withRightTotals(reply)).toBe(reply.replace('780 Tk', '840 Tk'));
  });

  it('leaves a right total, and keeps Bangla digits and commas', () => {
    const right = '- Burger: 350 Tk\n- Fries: 120 Tk\n- *Total: 470 Tk*';
    expect(withRightTotals(right)).toBe(right);
    expect(
      withRightTotals('- বার্গার: ৩৫০ টাকা\n- ফ্রাইজ: ১২০ টাকা\n- ডেলিভারি: ৬০ টাকা\n- *মোট: ৪৭০ টাকা*'),
    ).toBe('- বার্গার: ৩৫০ টাকা\n- ফ্রাইজ: ১২০ টাকা\n- ডেলিভারি: ৬০ টাকা\n- *মোট: ৫৩০ টাকা*');
    expect(
      withRightTotals('- Three-piece: 1,800 Tk\n- Georgette: 2,600 Tk\nTotal: 4,300 Tk'),
    ).toBe('- Three-piece: 1,800 Tk\n- Georgette: 2,600 Tk\nTotal: 4,400 Tk');
  });

  it('skips a subtotal line, which the items already make up', () => {
    const reply =
      '- 2 × Chicken Burger: 600 Tk\n- 1 × Coke: 60 Tk\n- Subtotal: 660 Tk\n- Delivery: 60 Tk\n- *Total: 720 Tk*';
    expect(withRightTotals(reply)).toBe(reply);
  });

  it('leaves what it cannot read with certainty', () => {
    // One item: the total may count things not listed.
    expect(withRightTotals('- Burger: 350 Tk\nTotal: 410 Tk')).toBe(
      '- Burger: 350 Tk\nTotal: 410 Tk',
    );
    // An item without one price breaks the sum.
    const mixed = '- Burger: 350 Tk\n- Fries (free with combo)\n- Coke: 60 Tk\nTotal: 470 Tk';
    expect(withRightTotals(mixed)).toBe(mixed);
    // A price list with no total, and plain text.
    expect(withRightTotals('- Haircut: 500 Tk\n- Facial: 1200 Tk')).toBe(
      '- Haircut: 500 Tk\n- Facial: 1200 Tk',
    );
    expect(withRightTotals('Total is 780 Tk.')).toBe('Total is 780 Tk.');
  });
});
