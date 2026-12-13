import type { TgInlineKeyboardMarkup } from '../telegram/types';

export interface MathChallengeData {
  a: number;
  b: number;
  operation: string;
  answer: number;
  choices: number[];
  question: string;
}

const OPERATIONS = ['加上(plus)', '减去(minus)', '乘以(time)', '除以(divide)'] as const;

function randomInt(min: number, maxInclusive: number, rng: () => number): number {
  return min + Math.floor(rng() * (maxInclusive - min + 1));
}

function shuffle<T>(arr: T[], rng: () => number): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

function cryptoRng(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0]! / 0x100000000;
}

export function createMathChallenge(rng: () => number = cryptoRng): MathChallengeData {
  const operation = OPERATIONS[Math.floor(rng() * OPERATIONS.length)]!;
  let a: number;
  let b: number;
  let answer: number;

  if (operation === '加上(plus)' || operation === '减去(minus)') {
    const x = randomInt(0, 50, rng);
    const y = randomInt(0, 50, rng);
    a = Math.max(x, y);
    b = Math.min(x, y);
    answer = operation === '加上(plus)' ? a + b : a - b;
  } else if (operation === '乘以(time)') {
    a = randomInt(0, 9, rng);
    b = randomInt(0, 9, rng);
    answer = a * b;
  } else {
    answer = randomInt(0, 9, rng);
    b = randomInt(1, 9, rng);
    a = answer * b;
  }

  const choiceCount = randomInt(3, 5, rng);
  const picked = new Set<number>([answer]);
  while (picked.size < choiceCount) {
    picked.add(randomInt(0, 99, rng));
  }
  const choices = shuffle([...picked], rng);
  const question = `${a} ${operation} ${b} 的结果是多少？\nWhat is the result of ${a} ${operation} ${b}`;

  return { a, b, operation, answer, choices, question };
}

export function mathGroupKeyboard(
  choices: number[],
  approveLabel: string,
  refuseLabel: string,
): TgInlineKeyboardMarkup {
  return {
    inline_keyboard: [
      choices.map((choice) => ({ text: String(choice), callback_data: String(choice) })),
      [
        { text: approveLabel, callback_data: '+' },
        { text: refuseLabel, callback_data: '-' },
      ],
    ],
  };
}

export function mathJoinRequestKeyboard(choices: number[], chatId: number): TgInlineKeyboardMarkup {
  return {
    inline_keyboard: [
      choices.map((choice) => ({ text: String(choice), callback_data: `${choice}|${chatId}` })),
    ],
  };
}

export function newTurnstileId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function turnstileAuthUrl(publicUrl: string, turnstileId: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/recaptcha?challenge=${encodeURIComponent(turnstileId)}`;
}

export function turnstileAuthKeyboard(url: string): TgInlineKeyboardMarkup {
  return {
    inline_keyboard: [[{ text: '开始验证', url }]],
  };
}

export function turnstileGroupKeyboard(
  botUsername: string,
  chatId: number,
  approveLabel: string,
  refuseLabel: string,
): TgInlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [{ text: '开始验证', url: `https://t.me/${botUsername}?start=${chatId}` }],
      [
        { text: approveLabel, callback_data: '+' },
        { text: refuseLabel, callback_data: '-' },
      ],
    ],
  };
}
