import { parseDecision } from './follow-up-model';

it('reads a Gemini JSON decision', () => {
  expect(
    parseDecision(
      '{"reason":"No reply for a day","followUp":true,"message":"Still interested?"}',
    ),
  ).toEqual({ reason: 'No reply for a day', message: 'Still interested?' });
  expect(
    parseDecision(
      '```json\n{"reason":"Customer said stop","followUp":false,"message":""}\n```',
    ),
  ).toEqual({ reason: 'Customer said stop', message: null });
});

it('rejects broken or empty decisions', () => {
  expect(() => parseDecision('not json')).toThrow();
  expect(() =>
    parseDecision('{"reason":"Due","followUp":true,"message":""}'),
  ).toThrow();
  expect(() => parseDecision('{"followUp":false,"message":""}')).toThrow();
});
