/**
 * Token estimation.
 *
 * We deliberately avoid a real tokenizer: pulling in tiktoken would add a
 * native dependency and pin the lab to one provider. The ablation results are
 * *ratios* between configurations, so a stable, slightly pessimistic estimator
 * is enough as long as every configuration is measured the same way.
 *
 * CJK code points are counted at ~1 token each; other text at ~4 chars/token.
 * When a provider returns real usage we record that instead and mark the
 * estimate as such (see `request/header.approxPromptTokens`).
 */

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  const cjk = text.match(CJK)?.length ?? 0
  const rest = text.length - cjk
  return Math.ceil(cjk + rest / 4)
}

export interface TokenSink {
  add(n: number): void
}

export function jsonTokens(value: unknown): number {
  return estimateTokens(JSON.stringify(value) ?? '')
}
