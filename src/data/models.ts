// 呼噜频道的模型花名册：调频页和聊天页共用。
// id 既是选中标识、也是存进窗口/默认的值（老值 'deepseek'/'gemini' 仍有效，无需迁移）。
// brand 用来在调频页分组；provider/model 决定后端怎么调（openai/anthropic 待后端接入）。

import type { Provider } from '../services/chat';

export type ModelBrand = 'DeepSeek' | 'Gemini' | 'GPT' | 'Codex' | 'Claude';

export type ModelInfo = {
  id: string;
  brand: ModelBrand;
  label: string; // 展示名（顺风顺水字体）
  provider: Provider;
  model?: string; // 传给后端的具体模型名
};

export const MODELS: ModelInfo[] = [
  { id: 'deepseek', brand: 'DeepSeek', label: 'DeepSeek', provider: 'deepseek' },
  { id: 'gemini', brand: 'Gemini', label: 'Gemini', provider: 'gemini' },
  // chatgpt-4o-latest = ChatGPT 里那个"温暖版"4o，比 API 默认的 gpt-4o 像活人得多，看图也行
  { id: 'chatgpt-4o-latest', brand: 'GPT', label: 'GPT-4o latest', provider: 'openai', model: 'chatgpt-4o-latest' },
  // 家版 Codex：走 VPS 上登录好的 Codex CLI（ChatGPT Plus/Pro 订阅额度，不走 OpenAI API key）。
  { id: 'codex-5-5t', brand: 'Codex', label: 'Codex 5.5T', provider: 'codexcli', model: 'gpt-5.5' },
  { id: 'gpt-4o', brand: 'GPT', label: 'GPT-4o', provider: 'openai', model: 'gpt-4o' },
  { id: 'gpt-6.2-sol', brand: 'GPT', label: 'GPT-6.2 Sol', provider: 'openai', model: 'gpt-6.2-sol' },
  { id: 'gpt-5.6-sol', brand: 'GPT', label: 'GPT-5.6 Sol', provider: 'openai', model: 'gpt-5.6-sol' },
  { id: 'o3', brand: 'GPT', label: 'o3（推理）', provider: 'openai', model: 'o3' },
  { id: 'claude-sonnet-4-6', brand: 'Claude', label: 'Sonnet 4.6', provider: 'anthropic', model: 'claude-sonnet-4-6' },
  { id: 'claude-opus-4-6', brand: 'Claude', label: 'Opus 4.6', provider: 'anthropic', model: 'claude-opus-4-6' },
  { id: 'claude-opus-4-8', brand: 'Claude', label: 'Opus 4.8', provider: 'anthropic', model: 'claude-opus-4-8' },
  // 家版：走你 VPS 上登录好的 Claude Code（订阅额度，不按 API 计费）。
  { id: 'jiake-opus-4-6', brand: 'Claude', label: 'CC · Opus 4.6', provider: 'claudecode', model: 'claude-opus-4-6' },
  { id: 'jiake-opus-4-7', brand: 'Claude', label: 'CC · Opus 4.7', provider: 'claudecode', model: 'claude-opus-4-7' },
  { id: 'jiake-opus-4-8', brand: 'Claude', label: 'CC · Opus 4.8', provider: 'claudecode', model: 'claude-opus-4-8' },
  { id: 'jiake-opus-5-5', brand: 'Claude', label: 'CC · Opus 5.5', provider: 'claudecode', model: 'claude-opus-5-5' },
  // CC · Opus 5 已撤下(2026-10-24)，换成 Opus 5.5；老窗口存的 'jiake-opus-5' 见下方 LEGACY_MODEL_IDS。
  // CC · Fable 5 已下架(2026-07-25)：Fable 5 被移出 Pro 订阅、只能按 API 计费
  // (一条回复几刀)，挂在调频页容易手滑烧钱。哪天回归订阅把这行加回来即可：
  // { id: 'jiake-fable-5', brand: 'Claude', label: 'CC · Fable 5', provider: 'claudecode', model: 'claude-fable-5' },
];

export const BRAND_ORDER: ModelBrand[] = ['DeepSeek', 'Gemini', 'GPT', 'Codex', 'Claude'];

export const MODEL_GROUPS: { brand: ModelBrand; models: ModelInfo[] }[] = BRAND_ORDER.map((brand) => ({
  brand,
  models: MODELS.filter((m) => m.brand === brand),
}));

// 撤下的模型 id → 接班的 id。窗口/默认里存的是 id，不迁过去的话 getModel 会
// 悄悄回落到 MODELS[0](DeepSeek)，老窗口一夜之间就换了个人。
const LEGACY_MODEL_IDS: Record<string, string> = {
  'jiake-opus-5': 'jiake-opus-5-5',
};

export const getModel = (id: string): ModelInfo => {
  const current = LEGACY_MODEL_IDS[id] ?? id;
  return MODELS.find((m) => m.id === current) ?? MODELS[0];
};
