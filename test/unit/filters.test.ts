import { describe, expect, it } from 'vitest';
import {
  classifyMessage,
  DEFAULT_KEYWORDS,
  extractDomains,
  normalizeText,
  validateSampleInput,
} from '../../src/domain/filters';
import { extractModerationContent } from '../../src/domain/message-content';
import { redactCaseText } from '../../src/domain/operations';
import { closestAdCase, similarityText } from '../../src/domain/similarity';
import { isAiReviewCandidate, parseAiReviewResponse } from '../../src/services/ai-review';

describe('ad-guard filters, rich content, similarity & AI parser', () => {
  it('folds traditional characters and strips zero-width separators', () => {
    expect(normalizeText('兼​職 日結 穩賺')).toBe('兼职 日结 稳赚');
    expect(extractDomains('visit https://sub.spam.example.com/path?a=1')).toContain('sub.spam.example.com');
  });

  it('extracts text and hidden URLs from inline buttons, polls, and checklists', () => {
    const extracted = extractModerationContent({
      message_id: 1,
      date: 1,
      chat: { id: -1001, type: 'supergroup' },
      text: '点下方按钮',
      reply_markup: {
        inline_keyboard: [[{ text: '日结高薪兼职', url: 'https://bad.example.org/join' }]],
      },
      checklist: {
        title: '任务列表',
        tasks: [{ text: '加入 t.me/+SecretInvite123' }],
      },
    });
    expect(extracted.text).toContain('日结高薪兼职');
    expect(extracted.links).toContain('https://bad.example.org/join');
    expect(extracted.mediaTypes.has('invite')).toBe(true);
  });

  it('classifies ads accurately while protecting anti-scam warnings and optional VPS preset', () => {
    const ad = classifyMessage(
      { text: '高薪日结兼职，私聊我加微信 wx_12345', links: [], mediaTypes: new Set() },
      { keywords: [...DEFAULT_KEYWORDS], domainAllowlist: [], domainDenylist: [], isNewMember: false },
    );
    expect(ad.permanentBan).toBe(true);

    const warning = classifyMessage(
      { text: '大家注意防骗！警惕私聊日结兼职骗子', links: [], mediaTypes: new Set() },
      { keywords: [...DEFAULT_KEYWORDS], domainAllowlist: [], domainDenylist: [], isNewMember: false },
    );
    expect(warning.permanentBan).toBe(false);
    expect(warning.deleteOnKeyword).toBe(false);

    const vpsText = { text: '长期供应纯手工 Google Voice 一手号，登录包保售后', links: [], mediaTypes: new Set<'link'>() };
    const offPreset = classifyMessage(vpsText, {
      keywords: [],
      domainAllowlist: [],
      domainDenylist: [],
      isNewMember: false,
      enableVpsPreset: false,
    });
    const onPreset = classifyMessage(vpsText, {
      keywords: [],
      domainAllowlist: [],
      domainDenylist: [],
      isNewMember: false,
      enableVpsPreset: true,
    });
    expect(offPreset.permanentBan).toBe(false);
    expect(onPreset.permanentBan).toBe(true);
  });

  it('enforces sample length, redaction, similarity, and strict AI JSON evidence verification', () => {
    expect(() => validateSampleInput('text', '太短')).toThrow();
    expect(validateSampleInput('domain', 'https://www.Bad.Example.com/abc').value).toBe('bad.example.com');

    const redacted = redactCaseText('联系 test@example.com 或 @spammer123 访问 https://a.co/x?p=1 电话 13800138000');
    expect(redacted).toContain('[邮箱]');
    expect(redacted).toContain('@user');
    expect(redacted).toContain('[号码]');

    const adSample = '诚招线上刷单代理日结三百元起无需经验';
    const cases = [
      { verdict: 'advertisement' as const, textRedacted: adSample, compact: similarityText(adSample) },
      { verdict: 'normal' as const, textRedacted: '请问 Cloudflare Workers 怎么绑定 D1 数据库', compact: similarityText('请问 Cloudflare Workers 怎么绑定 D1 数据库') },
    ];
    const match = closestAdCase('诚招线上刷单代理，日结三百元起，无需经验！', cases);
    expect(match).not.toBeNull();
    expect(match!.score).toBeGreaterThan(0.8);

    const borderline = classifyMessage(
      { text: '有几个内部名额可以私聊了解', links: [], mediaTypes: new Set() },
      { keywords: [], domainAllowlist: [], domainDenylist: [], isNewMember: false },
    );
    expect(isAiReviewCandidate('有几个内部名额可以私聊了解', borderline)).toBe(true);

    const okAi = parseAiReviewResponse(
      JSON.stringify({ decision: 'ad', confidence: 0.98, reason: '引流', evidence: ['内部名额'] }),
      '有几个内部名额可以私聊了解',
    );
    expect(okAi.decision).toBe('ad');

    const lowConf = parseAiReviewResponse(
      JSON.stringify({ decision: 'ad', confidence: 0.8, reason: '不确定', evidence: ['内部名额'] }),
      '有几个内部名额可以私聊了解',
    );
    expect(lowConf.decision).toBe('uncertain');

    expect(() =>
      parseAiReviewResponse(
        JSON.stringify({ decision: 'ad', confidence: 0.99, reason: '幻觉', evidence: ['原文没有这句话'] }),
        '有几个内部名额可以私聊了解',
      ),
    ).toThrow();
  });
});
