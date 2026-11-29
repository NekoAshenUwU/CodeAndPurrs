import { useState } from 'react';
import { getModel, MODEL_GROUPS } from '../data/models';

const knownModels = new Map(MODEL_GROUPS.flatMap(group => group.models.map(model => [model.id, model] as const)));
const modelKey = (id: string) => {
  const model = knownModels.get(id);
  return model?.model ?? model?.provider;
};

export function normalizeParticipants(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.filter((id): id is string => {
    const key = typeof id === 'string' ? modelKey(id) : undefined;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 3);
}

type Props = {
  primary: string;
  participants: string[];
  onSingle: (id: string) => void;
  onGroup: (ids: string[]) => void;
};

export function PurrModelPicker({ primary, participants, onSingle, onGroup }: Props) {
  const primaryId = getModel(primary).id;
  const [mode, setMode] = useState<'single' | 'group'>(participants.length >= 2 ? 'group' : 'single');
  const [draft, setDraft] = useState<string[]>(participants.length >= 2 ? participants : [primaryId]);
  const selectedKeys = new Set(draft.map(modelKey));
  const grouped = mode === 'group';
  const toggleMember = (id: string) => {
    setDraft(current => current.includes(id)
      ? current.filter(member => member !== id)
      : normalizeParticipants([...current, id]));
  };

  return (
    <div className="model-pop purr-model-picker" aria-label="聊天模型">
      <div className="purr-model-picker__modes" aria-label="聊天模式">
        <button type="button" aria-pressed={!grouped} onClick={() => setMode('single')}>单聊</button>
        <button type="button" aria-pressed={grouped} onClick={() => setMode('group')}>多人</button>
      </div>
      {grouped ? <p className="purr-model-picker__hint">选 2–3 个不同模型，每位都会回复。</p> : null}
      <div className="purr-model-picker__list" role={grouped ? 'group' : 'menu'} aria-label={grouped ? '选择多人模型' : '选择单聊模型'}>
        {MODEL_GROUPS.map(group => (
          <div key={group.brand} className="model-pop__group">
            <span className="model-pop__brand">{group.brand}</span>
            <div className="model-pop__pills">
              {group.models.map(model => {
                const selected = grouped ? draft.includes(model.id) : primaryId === model.id;
                const disabled = grouped && !selected && (draft.length === 3 || selectedKeys.has(modelKey(model.id)));
                return (
                  <button
                    key={model.id}
                    type="button"
                    role={grouped ? undefined : 'menuitemradio'}
                    aria-checked={grouped ? undefined : selected}
                    aria-pressed={grouped ? selected : undefined}
                    className={`model-pill${selected ? ' is-on' : ''}`}
                    disabled={disabled}
                    onClick={() => grouped ? toggleMember(model.id) : onSingle(model.id)}
                  >{model.label}</button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      {grouped ? (
        <div className="purr-model-picker__footer">
          <span aria-live="polite">已选 {draft.length} / 3</span>
          <button type="button" disabled={draft.length < 2} onClick={() => onGroup(draft)}>确定成员</button>
        </div>
      ) : null}
    </div>
  );
}
