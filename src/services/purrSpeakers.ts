import { MODELS, getModel } from '../data/models';
import { loadLocal, saveLocal } from './storage';

export const NEKO_SPEAKER_ID = 'neko';
export const NEKO_DISPLAY_NAME = 'Neko';

export type SpeakerOverride = { name?: string; avatar?: string };
export type SpeakerOverrides = Record<string, SpeakerOverride>;

const speakerKey = (id: string) => `purr-channel:speaker:${id}`;

function readSpeakerOverride(id: string): SpeakerOverride {
  const saved = loadLocal<SpeakerOverride>(speakerKey(id), {});
  return getModel(id).provider === 'claudecode' && saved.name?.trim() === '予予'
    ? { ...saved, name: 'Veyron' } : saved;
}

export function loadSpeakerOverrides(): SpeakerOverrides {
  const ids = [...MODELS.map((model) => model.id), NEKO_SPEAKER_ID];
  return Object.fromEntries(ids.map((id) => [id, readSpeakerOverride(id)]));
}

export function saveSpeakerOverride(id: string, patch: SpeakerOverride): SpeakerOverride {
  const key = speakerKey(id);
  const next = { ...readSpeakerOverride(id), ...patch };
  saveLocal(key, next);
  const saved = loadLocal<SpeakerOverride>(key, {});
  if (next.name !== saved.name || next.avatar !== saved.avatar) {
    throw new Error('保存失败，浏览器的本机空间可能已经用完。');
  }
  return next;
}

export function defaultSpeakerName(modelId: string): string {
  const model = getModel(modelId);
  if (model.id === 'gpt-6.2-sol') return 'Ashen';
  if (model.provider === 'claudecode') return 'Veyron';
  return model.label;
}

export function modelSpeaker(modelId: string, overrides: SpeakerOverrides, legacyAvatar: string) {
  const model = getModel(modelId);
  const saved = overrides[model.id];
  const savedName = saved?.name?.trim();
  const oldClaudeName = model.provider === 'claudecode' && savedName === '予予';
  return {
    name: savedName && !oldClaudeName ? savedName : defaultSpeakerName(model.id),
    avatar: saved?.avatar ?? (model.provider === 'claudecode' ? legacyAvatar : ''),
  };
}
