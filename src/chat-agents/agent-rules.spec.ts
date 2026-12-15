import {
  MAX_AGENT_RULES_CHARS,
  parseInput,
  validateCreate,
  validateUpdate,
} from './chat-agents.types';

// Agent Rules: the owner's own rules, in the behavior section next to the
// short-replies switch.
describe('agent_rules on the API', () => {
  it('is accepted in the behavior section and counts as a change', () => {
    const input = parseInput({
      behavior: { agent_rules: 'Never offer discounts.' },
    });
    expect(input.behavior).toEqual({ agent_rules: 'Never offer discounts.' });
    expect(() => validateUpdate(input)).not.toThrow();
    // Emptied, it is still a change: the owner cleared their rules.
    expect(() =>
      validateUpdate(parseInput({ behavior: { agent_rules: '' } })),
    ).not.toThrow();
  });

  it('refuses a wrong type and overlong rules', () => {
    expect(() => parseInput({ behavior: { agent_rules: 1 } })).toThrow();
    const long = {
      behavior: { agent_rules: 'a'.repeat(MAX_AGENT_RULES_CHARS + 1) },
    };
    expect(() => validateUpdate(parseInput(long))).toThrow(
      `behavior.agent_rules must be at most ${MAX_AGENT_RULES_CHARS} characters`,
    );
    expect(() =>
      validateCreate(parseInput({ agent: { name: 'Sales' }, ...long })),
    ).toThrow('behavior.agent_rules');
    expect(() =>
      validateUpdate(
        parseInput({
          behavior: { agent_rules: 'a'.repeat(MAX_AGENT_RULES_CHARS) },
        }),
      ),
    ).not.toThrow();
  });
});
