import { describe, expect, it } from 'vitest';
import {
  createMathChallenge,
  mathGroupKeyboard,
  mathJoinRequestKeyboard,
  newTurnstileId,
} from '../../src/domain/math';

describe('math challenge domain', () => {
  it('generates valid arithmetic challenges with answer inside unique choices', () => {
    for (let i = 0; i < 50; i++) {
      const ch = createMathChallenge();
      expect(ch.choices.length).toBeGreaterThanOrEqual(3);
      expect(ch.choices.length).toBeLessThanOrEqual(5);
      expect(new Set(ch.choices).size).toBe(ch.choices.length);
      expect(ch.choices).toContain(ch.answer);
      expect(ch.answer).toBeGreaterThanOrEqual(0);
      if (ch.operation === '除以(divide)') {
        expect(ch.b).toBeGreaterThanOrEqual(1);
        expect(ch.a).toBe(ch.answer * ch.b);
      }
    }
  });

  it('builds group and join-request keyboards properly', () => {
    const gKb = mathGroupKeyboard([1, 2, 3], 'PASS', 'DENY');
    expect(gKb.inline_keyboard).toHaveLength(2);
    expect(gKb.inline_keyboard[0]).toHaveLength(3);
    expect(gKb.inline_keyboard[1]?.map((b) => b.callback_data)).toEqual(['+', '-']);

    const jrKb = mathJoinRequestKeyboard([4, 5], -100123);
    expect(jrKb.inline_keyboard[0]?.map((b) => b.callback_data)).toEqual(['4|-100123', '5|-100123']);
  });

  it('generates 32-char hex turnstile IDs', () => {
    const id = newTurnstileId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
  });
});
