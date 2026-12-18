// 题库：图片 AI 识别录入 / 单题录入编辑 / 批量导入（JSON / 纯文本）。
import { useEffect, useRef, useState } from 'react';
import { getHealth } from '../ai/api';
import { DIFFICULTIES, type Difficulty, type Question, type QuestionType, type VisionCapability } from '../ai/types';
import { normalizeKnowledgePoints } from '../ai/knowledge';
import { QuestionFigureView } from '../figures/QuestionFigureView';
import { ACCEPT_ATTR } from '../images/imageFormat';
import { autoIngestKnowledge } from '../knowledge/knowledgeStore';
import { uid } from '../lib/id';
import { SUBJECT_IDS, SUBJECTS, subjectOf, type SubjectId } from '../subjects/subjects';
import { Select, Switch } from '../ui/controls';
import { Icon } from '../ui/icons';
import { SegGroup } from '../ui/Segmented';
import { ui, useUi } from '../ui/uiStore';
import { showModelError } from '../ui/ModelErrorDialog';
import { GradeField } from '../ai/GradeField';
import { bulkPutBankQuestions, extractBankFromImage, putBankQuestion } from './api';
import { BankFolderImport } from './BankFolderImport';
import { parseBankImportText, prepareBankImage } from './bankOps';
import type { BankExtractedItem, BankOrigin, BankQuestion } from './types';

type Notify = (m: string, k?: 'info' | 'error') => void;
export type BankEditTab = 'image' | 'folder' | 'single' | 'bulk';

interface Props {
  initial?: BankQuestion | null;
  initialTab?: BankEditTab;
  initialFolderJobId?: string;
  defaultSubject: SubjectId;
  defaultGrade: string;
  aiReady: { ok: boolean; reason?: string };
  onSaved: () => void;
  onClose: () => void;
  onViewBatch?: (batchId: string, label: string) => void;
  notify: Notify;
}

const BULK_PLACEHOLDER = `已知直角三角形两直角边为 3 和 4，则斜边长为（ ）
A. 5
B. 6
C. 7
D. 8
答案：A
解析：由勾股定理 $\\sqrt{3^2+4^2}=5$
知识点：勾股定理

（下一题之前空一行，或用 --- 分隔）`;

export function BankEditDialog({
  initial,
  initialTab,
  initialFolderJobId,
  defaultSubject,
  defaultGrade,
  aiReady,
  onSaved,
  onClose,
  onViewBatch,
  notify,
}: Props) {
  const isNew = !initial;
  const [tab, setTab] = useState<BankEditTab>(() => {
    if (!isNew) return 'single';
    if (initialTab) return initialTab;
    return aiReady.ok ? 'image' : 'folder';
  });
  const [origin, setOrigin] = useState<BankOrigin>(initial?.origin ?? 'own');
  const [subject, setSubject] = useState<SubjectId>(initial ? subjectOf(initial.subject) : defaultSubject);
  const [grade, setGrade] = useState(initial?.grade ?? defaultGrade);
  const [type, setType] = useState<QuestionType>(initial?.type ?? '单选');
  const [difficulty, setDifficulty] = useState<Difficulty>(initial?.difficulty ?? '中等');
  const [stem, setStem] = useState(initial?.question.stem ?? '');
  const [options, setOptions] = useState<string[]>(() => {
    const o = initial?.question.options.map((x) => x.text) ?? [];
    return o.length >= 2 ? o : ['', '', '', ''];
  });
  const [answer, setAnswer] = useState(initial?.question.answer ?? '');
  const [explanation, setExplanation] = useState(initial?.question.explanation ?? '');
  const [kpsText, setKpsText] = useState((initial?.question.knowledgePoints ?? []).join('、'));
  const [tagsText, setTagsText] = useState((initial?.tags ?? []).join('、'));
  const [reviewed, setReviewed] = useState(initial?.reviewed ?? true);
  const [saving, setSaving] = useState(false);
  const [bulkRaw, setBulkRaw] = useState('');

  // 图片 AI 识别状态
  const fileRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [imgData, setImgData] = useState<{ dataUrl: string; width: number; height: number; name: string } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [extItems, setExtItems] = useState<(BankExtractedItem & { selected: boolean })[]>([]);
  const [extInfoWarn, setExtInfoWarn] = useState<string | null>(null);
  const [visionCap, setVisionCap] = useState<VisionCapability | null>(null);
  const [allowLocalOcr, setAllowLocalOcr] = useState(false);
  const settingsTab = useUi().settingsTab;

  useEffect(() => {
    if (tab !== 'image') return;
    let alive = true;
    void getHealth()
      .then((h) => {
        if (alive && h.visionCapability) setVisionCap(h.visionCapability);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [tab, settingsTab]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.ui-menu, .fig-viewer-backdrop') && !document.querySelector('.harness-modal')) {
        e.stopImmediatePropagation();
        abortRef.current?.abort();
        onClose();
      }
    };
    window.addEventListener('keydown', k, true);
    return () => {
      window.removeEventListener('keydown', k, true);
      abortRef.current?.abort();
    };
  }, [onClose]);

  const handleImageFile = async (file: File | undefined | null) => {
    if (!file) return;
    try {
      const prepared = await prepareBankImage(file);
      setImgData({ ...prepared, name: file.name || '粘贴的图片' });
      setExtItems([]);
      setExtInfoWarn(null);
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  // 支持在「图片识别」页签直接 Ctrl/⌘+V 粘贴截图（捕获阶段优先接管，不穿透到底层白板）
  useEffect(() => {
    if (tab !== 'image') return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const it of items) {
        if (it.type.startsWith('image/')) {
          const f = it.getAsFile();
          if (f) {
            e.preventDefault();
            e.stopImmediatePropagation();
            void handleImageFile(f);
            return;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste, true);
    return () => window.removeEventListener('paste', onPaste, true);
  });

  const runExtract = async () => {
    if (!imgData || extracting) return;
    if (!aiReady.ok) return notify(`AI 不可用${aiReady.reason ? `：${aiReady.reason}` : ''}`, 'error');
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setExtracting(true);
    setExtItems([]);
    setExtInfoWarn(null);
    try {
      const res = await extractBankFromImage(
        {
          requestId: uid('bext_'),
          image: imgData.dataUrl,
          allowLocalOcr,
          hints: { subject, grade: grade.trim() || undefined, difficulty },
        },
        ac.signal,
      );
      if (res.personalInfoSuspected) {
        setExtInfoWarn(res.personalInfoNote || '图中疑似包含学生姓名或学号等个人信息，请确认已打码或忽略。');
      } else if (res.usedLocalOcr) {
        setExtInfoWarn('当前通过本机免费 OCR + 纯文本模型整理，并已尝试自动裁切配图。请重点核对数学符号（如 ÷、分式）后入库。');
      }
      if (!res.items.length) {
        notify('未在图片中识别出完整题目，请换一张更清晰的图片重试', 'error');
      } else {
        setExtItems(res.items.map((it) => ({ ...it, selected: true })));
        const recKps = res.items.flatMap((it) => it.knowledgePoints);
        if (recKps.length) {
          void autoIngestKnowledge({
            points: recKps,
            subject,
            grade: grade.trim() || undefined,
            source: 'ai_recognize',
          });
        }
      }
    } catch (e) {
      if ((e as { code?: string })?.code !== 'ABORTED') {
        showModelError({ task: '题库图片识题', error: e });
      }
    } finally {
      setExtracting(false);
    }
  };

  const saveExtracted = async () => {
    const chosen = extItems.filter((it) => it.selected && it.stem.trim());
    if (!chosen.length) return notify('请至少勾选一道要录入的题目', 'error');
    const now = Date.now();
    const records: BankQuestion[] = chosen.map((it, idx) => ({
      id: uid('bk_'),
      origin: 'own',
      subject,
      grade: it.grade || grade.trim(),
      type: it.type,
      difficulty: it.difficulty || difficulty,
      reviewed: it.answerFromImage,
      tags: ['图片录入'],
      source: { origin: 'image' },
      question: {
        type: it.type,
        stem: it.stem.trim(),
        options: it.type === '单选' || it.type === '多选' ? it.options : [],
        answer: it.answer.trim() || '略',
        explanation: it.explanation.trim() || '略',
        sourceRegionIds: [],
        checks: it.checks ?? [],
        knowledgePoints: normalizeKnowledgePoints(it.knowledgePoints, 4),
        needsFigure: it.figure?.image ? false : it.needsFigure,
        ...(it.figure ? { figure: it.figure } : it.needsFigure ? { figure: { required: true } } : {}),
      },
      usageCount: 0,
      createdAt: now - idx,
      updatedAt: now - idx,
    }));
    setSaving(true);
    try {
      const r = await bulkPutBankQuestions(records);
      notify(`已将 ${r.added} 道题录入「我的题」`);
      onSaved();
      onClose();
    } catch (e) {
      notify(`保存失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const isChoice = type === '单选' || type === '多选';
  const bulkPreview = bulkRaw.trim() ? parseBankImportText(bulkRaw, { subject, grade, type, difficulty, reviewed }) : { items: [] as BankQuestion[] };
  const types = SUBJECTS[subject].types;

  const saveSingle = async () => {
    if (!stem.trim()) return notify('请填写题干', 'error');
    const opts = isChoice ? options.map((t, i) => ({ label: String.fromCharCode(65 + i), text: t.trim() })).filter((o) => o.text) : [];
    if (isChoice && opts.length < 3) return notify('选择题至少需要 3 个选项', 'error');
    const now = Date.now();
    const q: Question = {
      ...(initial?.question ?? { sourceRegionIds: [], checks: [], needsFigure: false }),
      type,
      stem: stem.trim(),
      options: opts,
      answer: answer.trim() || '略',
      explanation: explanation.trim() || '略',
      knowledgePoints: normalizeKnowledgePoints(kpsText.split(/[,，、;；]/), 4),
    };
    const item: BankQuestion = {
      id: initial?.id ?? uid('bk_'),
      origin: isNew ? 'own' : origin,
      subject,
      grade: grade.trim(),
      type,
      difficulty,
      reviewed,
      tags: tagsText.split(/[,，、;；\s]/).map((s) => s.replace(/^#/, '').trim().slice(0, 20)).filter(Boolean).slice(0, 10),
      source: initial?.source ?? { origin: 'manual' },
      question: q,
      usageCount: initial?.usageCount ?? 0,
      createdAt: initial?.createdAt ?? now,
      updatedAt: now,
    };
    setSaving(true);
    try {
      await putBankQuestion(item);
      notify(isNew ? '已录入「我的题」' : '已保存');
      onSaved();
      onClose();
    } catch (e) {
      notify(`保存失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const saveBulk = async () => {
    if (!bulkPreview.items.length) return notify(bulkPreview.error || '没有可导入的题目', 'error');
    setSaving(true);
    try {
      const r = await bulkPutBankQuestions(bulkPreview.items);
      notify(`导入完成：新增 ${r.added} 道${r.updated ? `，更新 ${r.updated} 道` : ''}${r.invalid ? `，跳过 ${r.invalid} 道无效题` : ''}`);
      onSaved();
      onClose();
    } catch (e) {
      notify(`导入失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const extChosenCount = extItems.filter((it) => it.selected).length;

  return (
    <div className="choice-backdrop" onPointerDown={(e) => e.target === e.currentTarget && !extracting && onClose()}>
      <div className={`studio bank-dialog ${tab === 'folder' ? 'is-wide' : ''}`} role="dialog" aria-modal="true" aria-label={isNew ? '录入题库' : '编辑题目'}>
        <div className="studio-head">
          <span className="studio-head-icon">
            <Icon name="bank" size={17} />
          </span>
          <h3>{isNew ? '录入题库' : '编辑题目'}</h3>
          {isNew && (
            <SegGroup className="seg-sm" role="tablist" aria-label="录入方式">
              <button type="button" role="tab" aria-selected={tab === 'image'} className={tab === 'image' ? 'is-on' : ''} onClick={() => setTab('image')}>
                图片识别
              </button>
              <button type="button" role="tab" aria-selected={tab === 'folder'} className={tab === 'folder' ? 'is-on' : ''} onClick={() => setTab('folder')}>
                文件夹导入
              </button>
              <button type="button" role="tab" aria-selected={tab === 'single'} className={tab === 'single' ? 'is-on' : ''} onClick={() => setTab('single')}>
                单题
              </button>
              <button type="button" role="tab" aria-selected={tab === 'bulk'} className={tab === 'bulk' ? 'is-on' : ''} onClick={() => setTab('bulk')}>
                批量导入
              </button>
            </SegGroup>
          )}
          <span className="spacer" />
          <button className="icon-btn" aria-label="关闭" onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </div>

        {tab === 'folder' ? (
          <>
            <div className="bfi-top-defaults">
              <div className="bank-grid-4">
                <div className="bank-field">
                  <span>默认学科</span>
                  <Select
                    ariaLabel="默认学科"
                    value={subject}
                    options={SUBJECT_IDS.map((id) => ({ value: id, label: SUBJECTS[id].label }))}
                    onChange={(s) => {
                      setSubject(s);
                      if (!SUBJECTS[s].types.includes(type)) setType(SUBJECTS[s].types[0]);
                    }}
                    className="is-block"
                  />
                </div>
                <div className="bank-field">
                  <span>默认学段</span>
                  <GradeField value={grade} onChange={setGrade} />
                </div>
                <div className="bank-field">
                  <span>归属</span>
                  <div className="bank-origin-static">
                    <span className="bank-origin is-own">我的题</span>
                  </div>
                </div>
                <div className="bank-field">
                  <span>默认难度</span>
                  <SegGroup as="div" role="radiogroup" aria-label="默认难度">
                    {DIFFICULTIES.map((d) => (
                      <button key={d} type="button" role="radio" aria-checked={difficulty === d} className={difficulty === d ? 'is-on' : ''} onClick={() => setDifficulty(d)}>
                        {d}
                      </button>
                    ))}
                  </SegGroup>
                </div>
              </div>
            </div>
            <BankFolderImport
              subject={subject}
              grade={grade}
              difficulty={difficulty}
              aiReady={aiReady}
              initialJobId={initialFolderJobId}
              onSaved={onSaved}
              onClose={onClose}
              onViewBatch={onViewBatch}
              notify={notify}
            />
          </>
        ) : (
          <>
        <div className="bank-dialog-body">
          <section className="bank-section">
            <div className="bank-grid-4">
              <div className="bank-field">
                <span>学科</span>
                <Select
                  ariaLabel="学科"
                  value={subject}
                  options={SUBJECT_IDS.map((id) => ({ value: id, label: SUBJECTS[id].label }))}
                  onChange={(s) => {
                    setSubject(s);
                    if (!SUBJECTS[s].types.includes(type)) setType(SUBJECTS[s].types[0]);
                  }}
                  className="is-block"
                />
              </div>
              <div className="bank-field">
                <span>学段</span>
                <GradeField value={grade} onChange={setGrade} />
              </div>
              {tab === 'image' ? (
                <div className="bank-field">
                  <span>归属</span>
                  <div className="bank-origin-static">
                    <span className="bank-origin is-own">我的题</span>
                  </div>
                </div>
              ) : (
                <div className="bank-field">
                  <span>{tab === 'bulk' ? '默认题型' : '题型'}</span>
                  <Select ariaLabel="题型" value={type} options={types.map((t) => ({ value: t, label: t }))} onChange={setType} className="is-block" />
                </div>
              )}
              <div className="bank-field">
                <span>{tab === 'image' ? '默认难度' : '难度'}</span>
                <SegGroup as="div" role="radiogroup" aria-label="难度">
                  {DIFFICULTIES.map((d) => (
                    <button key={d} type="button" role="radio" aria-checked={difficulty === d} className={difficulty === d ? 'is-on' : ''} onClick={() => setDifficulty(d)}>
                      {d}
                    </button>
                  ))}
                </SegGroup>
              </div>
            </div>
            {!isNew && (
              <div className="bank-field">
                <span>题目归属</span>
                <SegGroup className="seg-sm" as="div" role="radiogroup" aria-label="题目归属">
                  <button type="button" role="radio" aria-checked={origin === 'own'} className={origin === 'own' ? 'is-on' : ''} onClick={() => setOrigin('own')}>
                    我的题
                  </button>
                  <button type="button" role="radio" aria-checked={origin === 'ai'} className={origin === 'ai' ? 'is-on' : ''} onClick={() => setOrigin('ai')}>
                    AI 生成
                  </button>
                </SegGroup>
              </div>
            )}
          </section>

          {tab === 'image' ? (
            <section className="bank-section">
              <input ref={fileRef} type="file" accept={ACCEPT_ATTR} hidden onChange={(e) => { void handleImageFile(e.target.files?.[0]); e.target.value = ''; }} />
              {!imgData ? (
                <div
                  className={`bank-dropzone ${dragging ? 'is-drag' : ''}`}
                  onClick={() => fileRef.current?.click()}
                  onDragEnter={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setDragging(true);
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
                    setDragging(true);
                  }}
                  onDragLeave={(e) => {
                    e.stopPropagation();
                    setDragging(false);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setDragging(false);
                    void handleImageFile(e.dataTransfer.files?.[0]);
                  }}
                >
                  <div className="bank-empty-art">
                    <Icon name="image" size={26} strokeWidth={1.5} />
                  </div>
                  <b>点击上传、拖入图片，或直接 Ctrl/⌘+V 粘贴截图</b>
                  <small>支持试卷、讲义、练习册拍照或截屏（PNG / JPG / WebP）；请确认图片不含学生姓名等个人信息</small>
                </div>
              ) : (
                <div className="bank-img-bar">
                  <img className="bank-img-preview" src={imgData.dataUrl} alt="待识别图片" />
                  <div className="bank-img-meta">
                    <b>{imgData.name}</b>
                    <small className="muted">
                      {imgData.width} × {imgData.height} · 请确认不含学生姓名等个人信息
                    </small>
                    <div className="bank-img-btns">
                      <button type="button" className="btn-plain btn-sm" disabled={extracting} onClick={() => fileRef.current?.click()}>
                        换一张图
                      </button>
                      {extracting ? (
                        <button type="button" className="btn-ghost btn-sm" onClick={() => abortRef.current?.abort()}>
                          取消识别
                        </button>
                      ) : (
                        <button type="button" className="btn-primary btn-sm" disabled={!aiReady.ok} title={aiReady.reason} onClick={() => void runExtract()}>
                          <Icon name="spark" size={14} /> {extItems.length ? '重新识别' : '开始 AI 识别'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {!aiReady.ok && (
                <div className="notice warn small">
                  AI 暂不可用（{aiReady.reason || '未配置模型'}），请先配置服务端模型，或切换到「单题 / 批量导入」。
                </div>
              )}

              {aiReady.ok && visionCap && visionCap.configured && !visionCap.supportsVision && (
                <div className="bfi-vision-banner">
                  <div className="bfi-vision-banner-body">
                    <b>
                      当前识图槽位为纯文本模型（{visionCap.endpoint?.providerName} · {visionCap.endpoint?.model}），不支持直接看图
                    </b>
                    <small>
                      推荐在「模型设置 → 板书/截屏识别（Vision）」绑定多模态模型（如 Qwen-VL / Gemini / 本机 Ollama VL）；也可临时开启下方本机免费 OCR + 自动裁图兜底。
                    </small>
                  </div>
                  <div className="bfi-vision-banner-actions">
                    <button type="button" className="btn-primary btn-sm" onClick={() => ui.openSettings('models')}>
                      去配置多模态识图模型
                    </button>
                    {visionCap.localOcrAvailable && (
                      <Switch
                        size="sm"
                        checked={allowLocalOcr}
                        onChange={setAllowLocalOcr}
                        label="使用本机免费 OCR + 自动裁图兜底"
                      />
                    )}
                  </div>
                </div>
              )}

              {extracting && (
                <div className="bank-state" style={{ padding: '20px 0' }}>
                  <span className="spinner" /> 正在识图并整理题目（约需数秒）…
                </div>
              )}

              {extInfoWarn && <div className="notice warn small">{extInfoWarn}</div>}

              {extItems.length > 0 && (
                <div className="bank-ext-list">
                  <div className="bank-section-title">识别到 {extItems.length} 道题（可修改后再录入「我的题」）</div>
                  {extItems.map((it, idx) => (
                    <div key={idx} className={`bank-ext-card ${it.selected ? 'is-on' : ''}`}>
                      <div className="bank-card-meta">
                        <button
                          type="button"
                          className={`bank-check ${it.selected ? 'is-on' : ''}`}
                          aria-label="勾选此题"
                          onClick={() => setExtItems((arr) => arr.map((x, j) => (j === idx ? { ...x, selected: !x.selected } : x)))}
                        >
                          {it.selected && <Icon name="check" size={12} strokeWidth={2.6} />}
                        </button>
                        <span className="bank-meta-text">
                          第 {idx + 1} 题 · {it.type} · {it.difficulty}
                        </span>
                        <span className="spacer" />
                        {it.figure?.image ? (
                          <span className="badge ok-badge">已裁切配图</span>
                        ) : it.needsFigure ? (
                          <span className="badge warn">需配图</span>
                        ) : null}
                        {it.answerFromImage ? <span className="badge ok-badge">原图含答案</span> : <span className="badge pending">AI 求解·待核对</span>}
                      </div>
                      {it.figure?.image && (
                        <div className="bank-ext-fig">
                          <QuestionFigureView q={{ ...it, sourceRegionIds: [], figure: it.figure }} maxH={132} />
                        </div>
                      )}
                      <textarea
                        className="field"
                        rows={2}
                        aria-label={`第 ${idx + 1} 题题干`}
                        value={it.stem}
                        onChange={(e) => setExtItems((arr) => arr.map((x, j) => (j === idx ? { ...x, stem: e.target.value } : x)))}
                      />
                      <div className="bank-grid-2">
                        <input
                          className="field"
                          aria-label={`第 ${idx + 1} 题答案`}
                          value={it.answer}
                          placeholder="答案"
                          onChange={(e) => setExtItems((arr) => arr.map((x, j) => (j === idx ? { ...x, answer: e.target.value } : x)))}
                        />
                        <input
                          className="field"
                          aria-label={`第 ${idx + 1} 题知识点`}
                          value={it.knowledgePoints.join('、')}
                          placeholder="知识点（顿号分隔）"
                          onChange={(e) =>
                            setExtItems((arr) =>
                              arr.map((x, j) => (j === idx ? { ...x, knowledgePoints: normalizeKnowledgePoints(e.target.value.split(/[,，、;；]/), 4) } : x)),
                            )
                          }
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          ) : tab === 'single' ? (
            <>
              <section className="bank-section">
                <label className="bank-field">
                  <span>
                    题干 <em>公式用 $…$，化学式用 \ce{'{…}'}</em>
                  </span>
                  <textarea className="field" rows={4} value={stem} autoFocus={isNew} onChange={(e) => setStem(e.target.value)} placeholder="输入题目内容…" />
                </label>
                {(initial?.question.figure?.image || initial?.question.figure?.required) && (
                  <div className="bank-field">
                    <span>题图预览</span>
                    <QuestionFigureView q={initial.question} maxH={160} />
                  </div>
                )}
                {isChoice && (
                  <div className="bank-field">
                    <span>选项</span>
                    <div className="bank-opt-edit">
                      {options.map((t, i) => (
                        <div key={i} className="bank-opt-row">
                          <span className="bank-opt-letter">{String.fromCharCode(65 + i)}</span>
                          <input className="field" value={t} onChange={(e) => setOptions((o) => o.map((x, j) => (j === i ? e.target.value : x)))} placeholder={`选项 ${String.fromCharCode(65 + i)}`} />
                          {options.length > 3 && (
                            <button type="button" className="icon-btn" aria-label="删除选项" onClick={() => setOptions((o) => o.filter((_, j) => j !== i))}>
                              <Icon name="close" size={14} />
                            </button>
                          )}
                        </div>
                      ))}
                      {options.length < 6 && (
                        <button type="button" className="bank-link bank-opt-add" onClick={() => setOptions((o) => [...o, ''])}>
                          <Icon name="plus" size={13} /> 添加选项
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </section>

              <section className="bank-section">
                <div className="bank-grid-2">
                  <label className="bank-field">
                    <span>答案</span>
                    <input className="field" value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder={isChoice ? '如 A 或 AC' : type === '判断' ? '正确 / 错误' : '最终结论'} />
                  </label>
                  <label className="bank-field">
                    <span>
                      知识点 <em>用顿号分隔，最多 4 个</em>
                    </span>
                    <input className="field" value={kpsText} onChange={(e) => setKpsText(e.target.value)} placeholder="勾股定理、全等三角形" />
                  </label>
                </div>
                <label className="bank-field">
                  <span>解析</span>
                  <textarea className="field" rows={3} value={explanation} onChange={(e) => setExplanation(e.target.value)} placeholder="解题步骤与得分点…" />
                </label>
                <label className="bank-field">
                  <span>
                    标签 <em>可选，如 期中真题、易错题</em>
                  </span>
                  <input className="field" value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="期中真题、易错题" />
                </label>
              </section>
            </>
          ) : (
            <section className="bank-section">
              <div className="notice info small">
                粘贴<b>题库导出的 JSON</b>，或<b>纯文本</b>：每题之间空一行，可写 <code>A. …</code>、<code>答案：</code>、<code>解析：</code>、<code>知识点：</code>。
              </div>
              <textarea className="field bank-bulk" rows={12} value={bulkRaw} onChange={(e) => setBulkRaw(e.target.value)} placeholder={BULK_PLACEHOLDER} />
              <div className={`bank-bulk-status ${bulkPreview.error ? 'is-error' : bulkPreview.items.length ? 'is-ok' : ''}`}>
                {!bulkRaw.trim() ? '等待粘贴内容…' : bulkPreview.error ? bulkPreview.error : `识别到 ${bulkPreview.items.length} 道题`}
              </div>
            </section>
          )}
        </div>

        <div className="studio-foot">
          <div className="studio-actions bank-foot">
            {tab !== 'image' && <Switch size="sm" checked={reviewed} onChange={setReviewed} label="答案已核对" hint={tab === 'bulk' ? '应用到这次导入的所有题' : undefined} />}
            <span className="spacer" />
            <button type="button" className="btn-ghost" onClick={onClose}>
              取消
            </button>
            {tab === 'image' ? (
              <button type="button" className="btn-primary" disabled={saving || extracting || !extChosenCount} onClick={() => void saveExtracted()}>
                {saving ? '保存中…' : extChosenCount ? `录入选中的 ${extChosenCount} 道题` : '录入选中题目'}
              </button>
            ) : tab === 'single' ? (
              <button type="button" className="btn-primary" disabled={saving || !stem.trim()} onClick={() => void saveSingle()}>
                {saving ? '保存中…' : isNew ? '录入我的题' : '保存'}
              </button>
            ) : (
              <button type="button" className="btn-primary" disabled={saving || !bulkPreview.items.length} onClick={() => void saveBulk()}>
                {saving ? '导入中…' : bulkPreview.items.length ? `导入 ${bulkPreview.items.length} 道题` : '导入题目'}
              </button>
            )}
          </div>
        </div>
          </>
        )}
      </div>
    </div>
  );
}
