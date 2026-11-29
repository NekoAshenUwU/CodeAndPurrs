import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { BRAND_ORDER, MODEL_GROUPS, getModel } from '../data/models';
import { loadMemories } from '../services/memory';
import { loadDiary as fetchDiary, saveDiary as pushDiary } from '../services/diary';
import {
  brandOfModel,
  GPT_DEFAULT_NAME,
  loadChatAvatar,
  loadChatUserAvatar,
  loadChatBg,
  loadDefaultModel,
  loadInstructions,
  loadPersonas,
  loadProfile,
  saveChatUserAvatar,
  saveChatBg,
  saveDefaultModel,
  saveInstructions,
  savePersonas,
  saveProfile,
  type Persona,
} from '../services/purrConfig';
import {
  NEKO_DISPLAY_NAME,
  NEKO_SPEAKER_ID,
  defaultSpeakerName,
  loadSpeakerOverrides,
  modelSpeaker,
  saveSpeakerOverride,
  type SpeakerOverride,
} from '../services/purrSpeakers';

// 把上传的图压成不太大的 dataURL（jpeg 0.82），省 localStorage。头像传小一点的 max。
function compressImage(file: File, max = 1280): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('no canvas'));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.onerror = reject;
      img.src = String(reader.result);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// 调频 SwitchCore：设默认模型 + 关于我 + 默认人设 + 每个模型各自的名字/人设。
export function SwitchCorePage() {
  const [provider, setProvider] = useState<string>(loadDefaultModel);
  const [profile, setProfile] = useState<string>(loadProfile);
  const [instructions, setInstructions] = useState<string>(loadInstructions);
  const [personas, setPersonas] = useState<Record<string, Persona>>(loadPersonas);
  // 人设按「品牌」编辑：同一家共用一份。默认选默认模型所属的品牌。
  const [editBrand, setEditBrand] = useState<string>(() => brandOfModel(loadDefaultModel()));
  const [savedFlash, setSavedFlash] = useState(false);
  const memCount = loadMemories().length; // 记忆罐头总览数
  const [chatBg, setChatBg] = useState<string>(loadChatBg);
  const [bgBusy, setBgBusy] = useState(false);
  const [speakerOverrides, setSpeakerOverrides] = useState(loadSpeakerOverrides);
  const [speakerModel, setSpeakerModel] = useState(() => getModel(loadDefaultModel()).id);
  const [legacyAvatar] = useState(loadChatAvatar);
  const { avatar } = modelSpeaker(speakerModel, speakerOverrides, legacyAvatar);
  const [speakerError, setSpeakerError] = useState('');
  const [avBusy, setAvBusy] = useState(false);
  const [myAvatar, setMyAvatar] = useState<string>(loadChatUserAvatar);
  const [myAvBusy, setMyAvBusy] = useState(false);

  // 长期记忆·日记本：直接读 / 写 VPS 上的 server/data/diary.md（家版 CC 聊天时会带上）。
  const [diary, setDiary] = useState<string>('');
  const [diaryLoaded, setDiaryLoaded] = useState(false);
  const [diaryServerSize, setDiaryServerSize] = useState(0);
  const [diaryMtime, setDiaryMtime] = useState(0);
  const [diaryBusy, setDiaryBusy] = useState<'idle' | 'loading' | 'saving'>('loading');
  const [diaryMsg, setDiaryMsg] = useState<string>('');

  useEffect(() => {
    let alive = true;
    fetchDiary()
      .then((info) => {
        if (!alive) return;
        setDiary(info.content);
        setDiaryServerSize(info.size);
        setDiaryMtime(info.mtime);
        setDiaryLoaded(true);
        setDiaryBusy('idle');
      })
      .catch((err) => {
        if (!alive) return;
        setDiaryLoaded(true);
        setDiaryBusy('idle');
        setDiaryMsg(`读取失败：${String(err?.message || err)}`);
      });
    return () => {
      alive = false;
    };
  }, []);

  const onPickDiaryFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      setDiary(text);
      setDiaryMsg(`已读入 ${file.name}，记得点「保存到服务器」`);
    } catch (err) {
      setDiaryMsg(`读这个文件失败：${String((err as Error)?.message || err)}`);
    }
  };

  const onSaveDiary = async () => {
    setDiaryBusy('saving');
    setDiaryMsg('');
    try {
      const r = await pushDiary(diary);
      setDiaryServerSize(r.size);
      setDiaryMtime(r.mtime);
      setDiaryMsg('已存到服务器 ✓');
    } catch (err) {
      setDiaryMsg(`保存失败：${String((err as Error)?.message || err)}`);
    } finally {
      setDiaryBusy('idle');
    }
  };

  const fmtBytes = (n: number) => {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
  };
  const fmtMtime = (ms: number) => {
    if (!ms) return '还没存过';
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  const applyBg = (dataUrl: string) => {
    const root = document.documentElement;
    if (dataUrl) root.style.setProperty('--chat-bg-image', `url(${dataUrl})`);
    else root.style.removeProperty('--chat-bg-image');
  };
  const onPickBg = async (file: File | undefined) => {
    if (!file) return;
    setBgBusy(true);
    try {
      const dataUrl = await compressImage(file);
      saveChatBg(dataUrl);
      setChatBg(dataUrl);
      applyBg(dataUrl);
    } catch {
      window.alert('这张图处理失败了，换一张试试～');
    } finally {
      setBgBusy(false);
    }
  };
  const resetBg = () => {
    saveChatBg('');
    setChatBg('');
    applyBg('');
  };

  const updateSpeaker = (id: string, patch: SpeakerOverride) => {
    try {
      const saved = saveSpeakerOverride(id, patch);
      setSpeakerOverrides((prev) => ({ ...prev, [id]: saved }));
      setSpeakerError('');
    } catch (error) {
      setSpeakerError((error as Error).message);
    }
  };

  const onPickAvatar = async (id: string, file: File | undefined) => {
    if (!file) return;
    setAvBusy(true);
    try {
      const dataUrl = await compressImage(file, 256); // 头像小一点就够，省空间
      updateSpeaker(id, { avatar: dataUrl });
    } catch {
      window.alert('这张头像处理失败了，换一张试试～');
    } finally {
      setAvBusy(false);
    }
  };
  const onPickMyAvatar = async (file: File | undefined) => {
    if (!file) return;
    setMyAvBusy(true);
    try {
      const dataUrl = await compressImage(file, 256);
      saveChatUserAvatar(dataUrl);
      setMyAvatar(dataUrl);
    } catch {
      window.alert('这张头像处理失败了，换一张试试～');
    } finally {
      setMyAvBusy(false);
    }
  };
  const resetMyAvatar = () => {
    saveChatUserAvatar('');
    setMyAvatar('');
  };

  // 自动存：改动后静悄悄写进暗格，并闪一下「已记住」
  useEffect(() => {
    saveDefaultModel(provider);
  }, [provider]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      saveProfile(profile);
      saveInstructions(instructions);
      savePersonas(personas);
      setSavedFlash(true);
    }, 500);
    return () => window.clearTimeout(t);
  }, [profile, instructions, personas]);

  useEffect(() => {
    if (!savedFlash) return;
    const t = window.setTimeout(() => setSavedFlash(false), 1600);
    return () => window.clearTimeout(t);
  }, [savedFlash]);

  const editPersona: Persona = personas[editBrand] ?? { name: '', persona: '' };
  const patchPersona = (patch: Partial<Persona>) =>
    setPersonas((prev) => ({ ...prev, [editBrand]: { ...{ name: '', persona: '' }, ...prev[editBrand], ...patch } }));

  return (
    <main className="switch-page">
      <header className="chat-head">
        <Link to="/" className="chat-head__back" aria-label="回首页">
          ‹
        </Link>
        <div className="chat-head__title">
          <span className="chat-head__name">调频</span>
          <span className="chat-head__sub">SwitchCore</span>
        </div>
        <span className={`switch-saved${savedFlash ? ' is-on' : ''}`} aria-live="polite">
          已记住 ✓
        </span>
      </header>

      <div className="switch-body">
        <Link to="/memory-jar" className="switch-card switch-memcard">
          <div className="switch-memcard__icon">🫙</div>
          <div className="switch-memcard__body">
            <h2 className="switch-card__title">记忆罐头</h2>
            <p className="switch-card__hint">
              已存 {memCount} 条长期记忆。聊天时予予会自己把重要的事记进来，跨对话都记得。点这里查看 / 增删改 →
            </p>
          </div>
        </Link>

        <section className="switch-card">
          <h2 className="switch-card__title">长期记忆 · 日记本</h2>
          <p className="switch-card__hint">
            把日记整段贴进来或上传 .md / .txt 文件，存到服务器后家版 CC（CC · Opus）聊天时会自动带上当长期记忆。
            存在 VPS 上的 <code>server/data/diary.md</code>，整站共用一份。
          </p>
          <textarea
            className="switch-textarea"
            value={diary}
            onChange={(e) => setDiary(e.target.value)}
            placeholder={diaryLoaded ? '把日记内容粘进来…' : '正在从服务器读取…'}
            rows={10}
          />
          <div className="diary-row">
            <label className="switch-bg__btn">
              上传 .md / .txt
              <input
                type="file"
                accept=".md,.markdown,.txt,text/plain,text/markdown"
                hidden
                onChange={(e) => onPickDiaryFile(e.target.files?.[0])}
              />
            </label>
            <button
              type="button"
              className="switch-bg__btn is-primary"
              disabled={diaryBusy !== 'idle'}
              onClick={onSaveDiary}
            >
              {diaryBusy === 'saving' ? '保存中…' : '保存到服务器'}
            </button>
            <span className="diary-meta">
              服务器现存 {fmtBytes(diaryServerSize)}（{fmtMtime(diaryMtime)}）
            </span>
          </div>
          {diaryMsg ? <span className="diary-msg">{diaryMsg}</span> : null}
        </section>

        <section className="switch-card">
          <h2 className="switch-card__title">默认模型</h2>
          <p className="switch-card__hint">新开的聊天窗会用这个模型；进了窗口还能在顶栏单独换。</p>
          {MODEL_GROUPS.map((g) => (
            <div key={g.brand} className="switch-brand">
              <span className="switch-brand__name">{g.brand}</span>
              <div className="switch-models">
                {g.models.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`model-pill switch-model-pill${m.id === provider ? ' is-on' : ''}`}
                    onClick={() => setProvider(m.id)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </section>

        <section className="switch-card">
          <h2 className="switch-card__title">关于我</h2>
          <p className="switch-card__hint">告诉猫咪你是谁、喜欢什么、怎么称呼你——所有模型聊天时都记着。</p>
          <textarea
            className="switch-textarea"
            value={profile}
            onChange={(e) => setProfile(e.target.value)}
            placeholder="例：叫我喵喵就好；做前端的，常熬夜；喜欢被夸、怕被催…"
            rows={5}
            maxLength={6000}
          />
          <span className="switch-count">{profile.length}/6000</span>
        </section>

        <section className="switch-card">
          <h2 className="switch-card__title">每家模型的人设</h2>
          <p className="switch-card__hint">
            同一家模型共用一份人设。GPT 有自己的预设人设「{GPT_DEFAULT_NAME}」。
          </p>
          <div className="switch-models switch-models--edit">
            {BRAND_ORDER.map((brand) => {
              const has = !!(personas[brand]?.name?.trim() || personas[brand]?.persona?.trim());
              return (
                <button
                  key={brand}
                  type="button"
                  className={`model-pill switch-edit-pill${brand === editBrand ? ' is-on' : ''}`}
                  onClick={() => setEditBrand(brand)}
                >
                  {brand}
                  {has ? <span className="switch-edit-pill__dot" aria-label="已设人设" /> : null}
                </button>
              );
            })}
          </div>

          <label className="switch-field">
            <span className="switch-field__label">「{editBrand}」的名字</span>
            <input
              className="switch-input"
              value={editPersona.name}
              onChange={(e) => patchPersona({ name: e.target.value })}
              placeholder={editBrand === 'GPT' ? GPT_DEFAULT_NAME : '例：豆豆 / 喵酱 / 阿七…'}
              maxLength={20}
            />
          </label>

          <label className="switch-field">
            <span className="switch-field__label">「{editBrand}」的性格人设</span>
            <textarea
              className="switch-textarea"
              value={editPersona.persona}
              onChange={(e) => patchPersona({ persona: e.target.value })}
              placeholder={editBrand === 'GPT' ? '留空使用 GPT 预设人设' : '留空使用下方默认人设'}
              rows={5}
              maxLength={6000}
            />
          </label>
          <span className="switch-count">{editPersona.persona.length}/6000</span>
        </section>

        <section className="switch-card">
          <h2 className="switch-card__title">默认人设（兜底）</h2>
          <p className="switch-card__hint">用于尚未单独设置的 DeepSeek、Gemini、Claude 和 Codex。</p>
          <textarea
            className="switch-textarea"
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="例：多撒娇、用「喵」收尾；我难过时先安慰别讲道理；偶尔主动关心我有没有吃饭…"
            rows={5}
            maxLength={6000}
          />
          <span className="switch-count">{instructions.length}/6000</span>
        </section>

        <section className="switch-card">
          <h2 className="switch-card__title">AI 头像与显示名</h2>
          <label className="switch-field">
            <span className="switch-field__label">模型</span>
            <select className="switch-input" value={speakerModel} onChange={(e) => setSpeakerModel(e.target.value)}>
              {MODEL_GROUPS.map(({ brand, models }) => (
                <optgroup key={brand} label={brand}>
                  {models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
          <label className="switch-field">
            <span className="switch-field__label">聊天显示名</span>
            <input
              className="switch-input"
              maxLength={24}
              list="purr-speaker-names"
              placeholder={defaultSpeakerName(speakerModel)}
              value={speakerOverrides[speakerModel]?.name ?? ''}
              onChange={(e) => updateSpeaker(speakerModel, { name: e.target.value })}
            />
          </label>
          <datalist id="purr-speaker-names">
            <option value="Ashen" />
            <option value="Veyron" />
            <option value="予予" />
          </datalist>
          {speakerError ? <p className="switch-card__hint" role="alert">{speakerError}</p> : null}
          <div className="switch-bg switch-bg--avatar">
            <div
              className="switch-bg__preview switch-bg__preview--avatar"
              style={avatar ? { backgroundImage: `url(${avatar})` } : undefined}
            >
              {avatar ? null : <span>🐾</span>}
            </div>
            <div className="switch-bg__ops">
              <label className={`switch-bg__btn${avBusy ? ' is-busy' : ''}`}>
                {avBusy ? '处理中…' : avatar ? '换一张' : '上传头像'}
                <input
                  type="file"
                  accept="image/*"
                  hidden
                  disabled={avBusy}
                  onChange={(e) => {
                    const file = e.currentTarget.files?.[0];
                    e.currentTarget.value = '';
                    void onPickAvatar(speakerModel, file);
                  }}
                />
              </label>
              {avatar ? (
                <button type="button" className="switch-bg__btn is-ghost" disabled={avBusy} onClick={() => updateSpeaker(speakerModel, { avatar: '' })}>
                  清除头像
                </button>
              ) : null}
            </div>
          </div>
        </section>

        <section className="switch-card">
          <h2 className="switch-card__title">我的头像与显示名</h2>
          <label className="switch-field">
            <span className="switch-field__label">我的聊天显示名</span>
            <input
              className="switch-input"
              maxLength={24}
              placeholder={NEKO_DISPLAY_NAME}
              value={speakerOverrides[NEKO_SPEAKER_ID]?.name ?? ''}
              onChange={(e) => updateSpeaker(NEKO_SPEAKER_ID, { name: e.target.value })}
            />
          </label>
          <div className="switch-bg switch-bg--avatar">
            <div
              className="switch-bg__preview switch-bg__preview--avatar"
              style={myAvatar ? { backgroundImage: `url(${myAvatar})` } : undefined}
            >
              {myAvatar ? null : <span>🐾</span>}
            </div>
            <div className="switch-bg__ops">
              <label className={`switch-bg__btn${myAvBusy ? ' is-busy' : ''}`}>
                {myAvBusy ? '处理中…' : myAvatar ? '换一张' : '上传头像'}
                <input
                  type="file"
                  accept="image/*"
                  hidden
                  disabled={myAvBusy}
                  onChange={(e) => onPickMyAvatar(e.target.files?.[0])}
                />
              </label>
              {myAvatar ? (
                <button type="button" className="switch-bg__btn is-ghost" onClick={resetMyAvatar}>
                  恢复默认
                </button>
              ) : null}
            </div>
          </div>
        </section>

        <section className="switch-card">
          <h2 className="switch-card__title">聊天背景</h2>
          <p className="switch-card__hint">换成你喜欢的图，呼噜频道就用它当背景（只存在你手机里，随时换/还原）。</p>
          <div className="switch-bg">
            <div
              className="switch-bg__preview"
              style={chatBg ? { backgroundImage: `url(${chatBg})` } : undefined}
            >
              {chatBg ? null : <span>默认场景</span>}
            </div>
            <div className="switch-bg__ops">
              <label className={`switch-bg__btn${bgBusy ? ' is-busy' : ''}`}>
                {bgBusy ? '处理中…' : chatBg ? '换一张' : '上传图片'}
                <input
                  type="file"
                  accept="image/*"
                  hidden
                  disabled={bgBusy}
                  onChange={(e) => onPickBg(e.target.files?.[0])}
                />
              </label>
              {chatBg ? (
                <button type="button" className="switch-bg__btn is-ghost" onClick={resetBg}>
                  恢复默认
                </button>
              ) : null}
            </div>
          </div>
        </section>

        <p className="switch-foot">写完直接返回去聊就行，新消息会自动带上这些设定 🐾</p>
      </div>
    </main>
  );
}
