// AI 图工作台（对话框）：原题配图 / 手绘转图共用。
// 左：依据（原题文字与图形条件，或手绘草图快照）；右：AI 结果（本机按绘图描述精确绘制）+ 作图取舍 + 一致性提醒。
// 生成 → 可「按要求调整」→ 勾选核对 → 去向：
//   原题配图：放到原题旁（已有则原位替换）；
//   手绘转图：保留草图（关闭）/ 替换草图（一个撤销步骤）/ 放在旁边；从检查器打开时还可「设为本题题图」。
import { useEffect, useRef, useState } from 'react';
import { store } from '../../board/store';
import { useStore } from '../../board/useStore';
import { elementsBBox } from '../../board/geometry';
import type { ImageEl } from '../../board/types';
import { uid } from '../../lib/id';
import { ensureAssets } from '../../images/assets';
import { db } from '../../persistence/storage';
import { MathText } from '../../ui/MathText';
import { Icon } from '../../ui/icons';
import { SegGroup } from '../../ui/Segmented';
import { ui, type StudioReq } from '../../ui/uiStore';
import { ApiFailure, friendlyHint, generateFigure, generateImageFigure, generateSketchFigure, type FigureResponse, type ImageFigureAspect } from '../../ai/api';
import { showModelError } from '../../ui/ModelErrorDialog';
import { buildSnapshot, canvasToDataUrl, composeSnapshot, hashString } from '../../ai/snapshot';
import { prefs } from '../../ai/genSession';
import { setCardQuestion } from '../../cards/cardOps';
import { createFigureAsset, dataUrlToCanvas } from '../figureAssets';
import { openFigureViewer } from '../FigureViewer';
import { checkInstruction, figureTimings, FIGURE_INSTRUCTION_MAX, makeAiMeta, makeImageAiMeta } from './aiFigure';
import { analyzeFigure, localFigure, type FigureSpec } from './dsl';
import { FigureSketch } from './FigureSketch';
import { FigureDrawingAnim } from './FigureDrawingAnim';
import { FigureTools } from './FigureTools';
import { boardFigureCandidate, buildSketchRequest, buildSourceFigureRequest, nearbyText, sourceFigureConditions, sourceStem, type BoardFigureCandidate, type BoardFigureMeta } from './boardFigure';
import { confirmedOfSource, placeSketchFigure, placeSourceFigure, renderSpec } from './boardFigureOps';

type Notify = (m: string, k?: 'info' | 'error') => void;
type SpecOk = Extract<BoardFigureCandidate, { ok: true }> & { engine: 'spec'; timings: string; canvas: HTMLCanvasElement; instruction: string; at: number };
type ImageOk = { engine: 'image'; canvas: HTMLCanvasElement; prompt: string; model: string; summary: string; instruction: string; at: number };
type Ok = SpecOk | ImageOk;

function CanvasView({ canvas, label, spec, engine }: { canvas: HTMLCanvasElement; label: string; spec?: FigureSpec; engine: 'spec' | 'image' }) {
  const open = () => openFigureViewer({ title: label, spec, canvas, engine, width: canvas.width, height: canvas.height });
  return (
    <div className="studio-canvas-wrap">
      <canvas
        className="studio-canvas"
        role="img"
        aria-label={`${label}（点击放大查看细节）`}
        title="点击放大查看细节"
        onClick={open}
        ref={(c) => {
          if (!c) return;
          c.width = canvas.width;
          c.height = canvas.height;
          c.getContext('2d')?.drawImage(canvas, 0, 0);
        }}
      />
      <button
        type="button"
        className="fig-zoom-btn"
        title="放大查看细节"
        aria-label="放大查看细节"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); open(); }}
      >
        <Icon name="zoom" size={13} />
        <span>放大查看</span>
      </button>
    </div>
  );
}

export function FigureStudio({
  req,
  aiReady,
  notify,
}: {
  req: StudioReq;
  aiReady: { ok: boolean; reason?: string; detail?: string; kind?: 'config' | 'net' | 'auth'; imageModel?: string | null };
  notify: Notify;
}) {
  const elements = useStore((s) => s.board.elements);
  const existing = req.existingId ? (elements.find((e) => e.id === req.existingId) as (ImageEl & { figure?: BoardFigureMeta }) | undefined) : undefined;
  const prevSpec: FigureSpec | undefined = existing?.figure?.spec;
  const [engine, setEngine] = useState<'spec' | 'image'>(() => (existing?.figure?.engine === 'image' ? 'image' : 'spec'));
  const [referenceImage, setReferenceImage] = useState<string>();
  const [aspect, setAspect] = useState<ImageFigureAspect>('4:3');
  const [instruction, setInstruction] = useState('');
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState<null | 'gen' | 'save'>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Ok | null>(null);
  const [checked, setChecked] = useState(false);
  const [sketch, setSketch] = useState<{ url: string; canvas?: HTMLCanvasElement; text: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const close = () => {
    abort.current?.abort();
    ui.closeStudio();
  };
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('.ui-menu, .ctx-menu, .fig-viewer-backdrop')) return;
      e.stopImmediatePropagation();
      close();
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 原题：识别确认过的文字（会话里的或这段原题生成过的题卡里的）
  const confirmed = req.mode === 'source' ? (req.confirmed ?? confirmedOfSource(req.sourceIds)) : null;

  // 手绘：准备草图快照（只含选中的笔迹，不画区域编号）与图旁文字；调整已有转图时用当时存下的快照
  useEffect(() => {
    if (req.mode !== 'sketch') return;
    let alive = true;
    (async () => {
      if (existing?.figure?.origin === 'sketch' && existing.figure.sketchHash) {
        const url = await db.getSnapshot(existing.figure.sketchHash).catch(() => undefined);
        if (alive) setSketch(url ? { url, text: existing.figure.nearbyText ?? '' } : null);
        if (!url && alive) setError('找不到当时的草图快照，请重新圈选草图。');
        return;
      }
      const els = store.getElements(req.sketchIds);
      if (!els.length) return setError('草图已不在白板上。');
      const missing = await ensureAssets(els);
      if (missing.length) return setError('选区中有图片未能从本机读取。');
      const snap = buildSnapshot(els);
      const canvas = composeSnapshot(snap, [], false);
      const text = nearbyText(store.board.elements, elementsBBox(els), new Set(req.sketchIds));
      if (alive) setSketch({ url: canvasToDataUrl(canvas), canvas, text });
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req]);

  const chk = checkInstruction(instruction, req.mode === 'source' ? 'stem' : 'explanation');
  const editable = result?.engine === 'spec' ? result : !result && engine === 'spec' ? existing?.figure : undefined;
  const basePrev = result?.engine === 'spec' ? result.spec : prevSpec;
  const reference = req.mode === 'source' ? referenceImage : sketch?.url;
  const imageModelName = aiReady.imageModel ?? null;
  const canRunImage = (req.mode === 'source' || !!reference) && Boolean(imageModelName) && aiReady.kind !== 'net' && aiReady.kind !== 'auth';
  const local = engine === 'spec' && req.mode === 'source' && confirmed && reference === undefined && !instruction.trim()
    ? localFigure(buildSourceFigureRequest({ requestId: '', confirmed, type: req.type, subject: req.subject ?? prefs.params().subject })) : undefined;
  const canRun = reference !== '' && (engine === 'image' ? canRunImage : aiReady.ok || !!local);

  const run = async (mode: 'fresh' | 'adjust') => {
    if (!canRun || busy || chk.errors.length) return;
    if (engine === 'spec' && mode === 'adjust' && !instruction.trim())
      return setError('请先写一句调整要求，例如「长方体的高画长一点」「标出 M 点」「去掉网格」。');
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setBusy('gen');
    setProgress('正在准备绘图资料…');
    setChecked(false);
    setError(null);
    const p = prefs.params();
    try {
      if (engine === 'image') {
        if (req.mode === 'source' && !confirmed)
          throw new ApiFailure('NO_SOURCE', '请先识别并确认原题文字。');
        if (req.mode === 'sketch' && !reference)
          throw new ApiFailure('NO_SKETCH', '未找到草图，请重新圈选。');
        const requestId = uid('ig');
        const input = req.mode === 'source' && confirmed
          ? buildSourceFigureRequest({
              requestId, confirmed, type: req.type, subject: req.subject ?? p.subject,
              grade: req.grade ?? p.grade, instruction,
            })
          : {
              requestId, target: 'stem' as const, subject: p.subject, grade: p.grade, instruction,
              question: {
                type: '解答' as const, stem: sketch?.text || '按参考图精修手绘草图，保留原有结构和标注。',
                options: [], answer: '', explanation: '', knowledgePoints: [],
              },
              figureConditions: '',
            };
        setProgress('正在等待生图模型返回图片…');
        const res = await generateImageFigure({ ...input, aspect, referenceImage: reference }, ac.signal);
        if (ac.signal.aborted) return;
        setProgress('正在读取图片…');
        const canvas = await dataUrlToCanvas(res.imageDataUrl);
        if (ac.signal.aborted) return;
        setResult({ engine: 'image', canvas, prompt: res.prompt, model: res.model, summary: res.summary, instruction, at: Date.now() });
        return;
      }
      let res: FigureResponse;
      let givenText = '';
      setProgress('正在提交绘图请求…');
      if (req.mode === 'source') {
        if (!confirmed) throw new ApiFailure('NO_SOURCE', '这段原题还没有识别确认过的文字：先圈选它出题（或在识别核对时配图）。');
        const input = buildSourceFigureRequest({ requestId: uid('fg'), confirmed, type: req.type, subject: req.subject ?? p.subject, grade: req.grade ?? p.grade, instruction, previous: mode === 'adjust' ? basePrev : undefined });
        givenText = input.question.stem;
        res = mode === 'fresh' && local ? local : await generateFigure({ ...input, referenceImage }, ac.signal, setProgress);
      } else {
        if (!sketch) throw new ApiFailure('NO_SKETCH', '草图快照未就绪，请重新圈选。');
        const input = buildSketchRequest({ requestId: uid('sk'), image: sketch.url, nearbyText: sketch.text, subject: p.subject, grade: p.grade, instruction, previous: mode === 'adjust' ? basePrev : undefined });
        res = await generateSketchFigure(input, ac.signal, setProgress);
      }
      if (ac.signal.aborted) return;
      setProgress('正在本机校验并绘制…');
      const started = performance.now();
      const c = boardFigureCandidate(res, req.mode, givenText);
      if (!c.ok) return setError(c.message);
      const canvas = renderSpec(c.spec);
      if (typeof canvas === 'string') return setError(canvas);
      setResult({ ...c, engine: 'spec', canvas, instruction, at: Date.now(), timings: figureTimings(res.timing, started) });
    } catch (e) {
      if (ac.signal.aborted || (e instanceof ApiFailure && e.code === 'ABORTED')) return;
      const f = e instanceof ApiFailure ? e : new ApiFailure('ERROR', e instanceof Error ? e.message : String(e));
      setError(`${f.message}${friendlyHint(f.code) ? ' ' + friendlyHint(f.code) : ''}`);
      if (f.code !== 'NO_SOURCE' && f.code !== 'NO_SKETCH') {
        showModelError({ task: engine === 'image' ? 'AI 生图配图' : req.mode === 'sketch' ? '手绘转图' : 'AI 原题配图', error: f });
      }
    } finally {
      if (abort.current === ac) {
        abort.current = null;
        setBusy(null);
      }
    }
  };

  const meta = async (r: Ok): Promise<BoardFigureMeta> => {
    const base: BoardFigureMeta =
      r.engine === 'image'
        ? { origin: req.mode === 'source' ? 'ai-source' : 'sketch', engine: 'image', prompt: r.prompt, model: r.model, summary: r.summary, assumptions: [], issues: [], generatedAt: r.at }
        : { origin: req.mode === 'source' ? 'ai-source' : 'sketch', engine: 'spec', spec: r.spec, summary: r.summary, assumptions: r.assumptions, issues: r.issues.map((i) => i.message.slice(0, 300)).slice(0, 12), generatedAt: r.at };
    if (r.instruction.trim()) base.instruction = r.instruction.trim().slice(0, FIGURE_INSTRUCTION_MAX);
    if (req.mode === 'source') base.sourceIds = req.sourceIds;
    else {
      if (sketch?.url) {
        const hash = await hashString(sketch.url);
        await db.putSnapshot(hash, sketch.url).catch(() => undefined);
        base.sketchHash = hash;
      } else if (existing?.figure?.sketchHash) base.sketchHash = existing.figure.sketchHash;
      if (sketch?.text) base.nearbyText = sketch.text;
    }
    return base;
  };

  const act = async (how: 'source' | 'replace' | 'beside' | 'update' | 'attach') => {
    if (!result || !checked || busy) return;
    setBusy('save');
    try {
      if (how === 'attach' && req.mode === 'sketch' && req.attachCardId) {
        const card = store.getCard(req.attachCardId);
        if (!card) throw new Error('题卡已被删除');
        if (result.engine === 'spec') {
          const a = analyzeFigure(result.spec, { target: 'stem', givenText: card.question.stem });
          if (a.errors.length) throw new Error(a.errors.join('；'));
        }
        const ref = await createFigureAsset(result.canvas, { origin: 'ai', originRef: card.id });
        ref.ai = result.engine === 'image'
          ? makeImageAiMeta(result, 'stem', result.instruction, result.at, Date.now())
          : makeAiMeta({ ok: true, spec: result.spec, summary: result.summary, assumptions: result.assumptions, issues: result.issues }, 'stem', result.instruction, result.at, Date.now());
        setCardQuestion(card.id, { ...card.question, figure: { ...card.question.figure, required: true, image: ref } }, '配图');
        notify('已设为本题题图（学生版与教师版都会显示）');
      } else if (how === 'source' && req.mode === 'source') {
        const id = await placeSourceFigure(req.sourceIds, result.canvas, await meta(result));
        if (!id) throw new Error('原题已不在白板上');
        notify(existing ? '已替换原题配图（可撤销）' : '已把配图放在原题旁边；之后从这段原题出题会把它作为图形条件');
      } else if (req.mode === 'sketch') {
        const ids = how === 'update' && existing ? [existing.id] : req.sketchIds;
        const id = await placeSketchFigure(ids, result.canvas, await meta(result), how === 'source' || how === 'attach' ? 'beside' : how);
        if (!id) throw new Error('草图已不在白板上');
        notify(how === 'beside' ? '已把规范图放在草图旁边' : '已用规范图替换草图（Ctrl+Z 可恢复草图）');
      }
      ui.closeStudio();
    } catch (e) {
      notify(`放置失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const strict = result?.engine === 'spec' ? result.issues.filter((i) => i.level === 'strict') : [];
  const info = result?.engine === 'spec' ? result.issues.filter((i) => i.level === 'info') : [];
  const title = req.mode === 'source' ? (existing ? '调整原题配图' : '为原题配图') : existing ? '调整手绘转图' : '手绘转图';

  return (
    <div className="choice-backdrop" onPointerDown={(e) => e.target === e.currentTarget && !busy && close()}>
      <div className="studio" role="dialog" aria-label={title}>
        <header className="studio-head">
          <span className="studio-head-icon">
            <Icon name="spark" size={17} />
          </span>
          <div className="studio-head-text">
            <h3>{title}</h3>
            <span className="studio-head-sub">
              {engine === 'image' ? '调用已配置的生图模型直出白底配图' : 'AI 输出结构化绘图描述，本机按规则精确绘制'}
            </span>
          </div>
          <SegGroup aria-label="配图方式">
            <button type="button" className={engine === 'spec' ? 'is-on' : ''} disabled={!!busy} onClick={() => (setEngine('spec'), setError(null))}>
              规则矢量图
            </button>
            <button type="button" className={engine === 'image' ? 'is-on' : ''} disabled={!!busy} onClick={() => (setEngine('image'), setError(null))}>
              生图模型
            </button>
          </SegGroup>
          <span className="spacer" />
          <button className="icon-btn" aria-label="关闭" onClick={close} disabled={busy === 'save'}>
            <Icon name="close" size={16} />
          </button>
        </header>
        <div className="studio-body">
          <section className="studio-col">
            <div className="studio-label">{req.mode === 'source' ? '原题（识别确认后的文字）' : '手绘草图'}</div>
            {req.mode === 'source' ? (
              confirmed ? (
                <div className="studio-src">
                  <MathText text={sourceStem(confirmed) || '（没有文字）'} />
                  {sourceFigureConditions(confirmed) && <p className="muted small">{sourceFigureConditions(confirmed)}</p>}
                </div>
              ) : (
                <div className="notice warn small">这段原题还没有识别确认过的文字。先圈选它出题（识别核对时也可以直接配图）。</div>
              )
            ) : sketch ? (
              <>
                <img className="studio-canvas" src={sketch.url} alt="草图快照" />
                {sketch.text && <p className="muted small">图旁文字：{sketch.text.slice(0, 120)}{sketch.text.length > 120 ? '…' : ''}</p>}
              </>
            ) : (
              <div className="studio-empty">
                <span className="spinner" /> 正在准备草图…
              </div>
            )}
            {req.mode === 'source' && confirmed && (
              <FigureSketch engine={engine} disabled={!!busy} onChange={setReferenceImage} />
            )}
            <p className="muted small studio-send">
              {req.mode === 'sketch'
                ? '发送：这张草图快照与图旁文字。请确认不含学生姓名等个人信息。'
                : local ? '本题可在本机直接构造，无需发送题目。' : referenceImage
                  ? '发送：原题文字、已确认的图形条件与上方草图。'
                  : '发送：原题文字与已确认的图形条件（不发送图片）。'}
            </p>
          </section>
          <section className="studio-col is-result">
            <div className="studio-label">绘图结果</div>
            {busy === 'gen' ? (
              <FigureDrawingAnim message={progress} engine={engine} onStop={() => abort.current?.abort()} />
            ) : result ? (
              <>
                <CanvasView canvas={result.canvas} label="绘图结果预览" spec={result.engine === 'spec' ? result.spec : undefined} engine={result.engine} />
                {result.summary && <p className="small">{result.summary}</p>}
                {result.engine === 'spec' && <small className="muted">{result.timings}</small>}
                {result.engine === 'image' ? (
                  <details className="fig-prompt-details">
                    <summary>查看生图提示词（{result.model}）</summary>
                    <p>{result.prompt}</p>
                  </details>
                ) : (
                  <>
                    {result.assumptions.length > 0 && (
                      <ul className="fig-ai-list small">
                        {result.assumptions.map((a, i) => (
                          <li key={i}>{a}</li>
                        ))}
                      </ul>
                    )}
                    {strict.map((i, k) => (
                      <div key={'s' + k} className="notice error small">
                        图与记号不一致：{i.message}
                      </div>
                    ))}
                    {info.map((i, k) => (
                      <div key={'i' + k} className="notice warn small">
                        {i.message}
                      </div>
                    ))}
                  </>
                )}
              </>
            ) : existing ? (
              <>
                <p className="muted small">当前的图（写一句调整要求后点「按要求调整」，或点「重新生成」从头画）：</p>
                {existing.figure?.summary && <p className="small">{existing.figure.summary}</p>}
              </>
            ) : (
              <div className="studio-empty">点「生成」开始</div>
            )}
            {editable?.spec && busy !== 'gen' && (
              <FigureTools spec={editable.spec} disabled={!!busy} existing={!result}
                context={confirmed ? { target: 'stem', givenText: sourceStem(confirmed) || sourceFigureConditions(confirmed) } : { target: 'explanation' }}
                onChange={(spec, canvas, issues) => {
                  setResult({ ok: true, engine: 'spec', spec, canvas, issues, at: Date.now(),
                    summary: editable.summary, assumptions: editable.assumptions, instruction: editable.instruction ?? '', timings: '本机编辑 · 未调用模型' });
                  setChecked(false);
                  setError(null);
                }} />
            )}
          </section>
        </div>
        <footer className="studio-foot">
          {engine === 'image' && (
            <div className="fig-aspect-row">
              {imageModelName ? (
                <span className="fig-engine-pill">
                  当前生图模型：<strong>{imageModelName}</strong>
                  <button type="button" className="link-btn" onClick={() => ui.openSettings('models')}>
                    更换
                  </button>
                </span>
              ) : (
                <div className="notice info small" style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <span>尚未配置专用生图模型</span>
                  <button type="button" className="btn-primary btn-sm" onClick={() => ui.openSettings('models')}>
                    去配置生图模型
                  </button>
                </div>
              )}
              {imageModelName && (
                <SegGroup aria-label="画幅比例">
                  {(['4:3', '1:1', '16:9'] as const).map((a) => (
                    <button key={a} type="button" className={aspect === a ? 'is-on' : ''} disabled={!!busy} onClick={() => setAspect(a)}>
                      {a}
                    </button>
                  ))}
                </SegGroup>
              )}
            </div>
          )}
          <textarea
            className="field"
            rows={2}
            maxLength={FIGURE_INSTRUCTION_MAX}
            value={instruction}
            disabled={!!busy}
            placeholder={
              engine === 'image'
                ? '可选：画面与风格要求，例如「简约黑白线条试卷插画；俯视图视角」（请勿填写个人信息）'
                : req.mode === 'sketch'
                  ? '可选：调整要求，例如「长方体的高画长一点」「标出 M 为 CC₁ 中点」（请勿填写个人信息）'
                  : '可选：调整要求，例如「把 M 标在 CC₁ 中点」「换个视角」（请勿填写个人信息）'
            }
            onChange={(e) => setInstruction(e.target.value)}
          />
          {chk.errors.map((m) => (
            <div key={m} className="notice error small">
              {m}
            </div>
          ))}
          {error && <div className="notice error small">{error}</div>}
          {engine === 'spec' && !aiReady.ok && !local && <div className="notice warn small">{aiReady.reason ?? 'AI 服务不可用'}</div>}
          <div className="studio-actions">
            <button className="btn-plain btn-sm" disabled={!canRun || !!busy || chk.errors.length > 0} onClick={() => void run('fresh')}>
              {busy === 'gen' ? <span className="spinner" /> : <Icon name="spark" size={14} />}
              {reference !== undefined
                ? (engine === 'image' ? '参考草图生成' : '识别并精修草图')
                : local ? '本机绘制' : result || existing ? '重新生成' : engine === 'image' ? '用生图模型生成' : '生成'}
            </button>
            {engine === 'spec' && (result?.engine === 'spec' || basePrev) && (
              <button className="btn-ghost btn-sm" disabled={!canRun || !!busy || !instruction.trim()} onClick={() => void run('adjust')}>
                按要求调整
              </button>
            )}
            {busy === 'gen' && (
              <button className="link-btn" onClick={() => abort.current?.abort()}>
                停止
              </button>
            )}
            <span className="spacer" />
            {result && (
              <label className="review-check">
                <input type="checkbox" checked={checked} disabled={!!busy} onChange={(e) => setChecked(e.target.checked)} />
                {req.mode === 'source' ? '我已核对：点名、数值、记号都与原题一致' : '我已核对：标注、结构与草图一致'}
              </label>
            )}
          </div>
          {result && (
            <div className="studio-actions is-final">
              {req.mode === 'source' ? (
                <button className="btn-primary btn-sm" disabled={!checked || !!busy} onClick={() => void act('source')}>
                  {existing ? '替换原题配图' : '放到原题旁边'}
                </button>
              ) : (
                <>
                  <button className="btn-ghost btn-sm" disabled={!!busy} onClick={close} title="不改动白板">
                    保留草图
                  </button>
                  {existing ? (
                    <button className="btn-primary btn-sm" disabled={!checked || !!busy} onClick={() => void act('update')}>
                      替换这张图
                    </button>
                  ) : (
                    <>
                      <button className="btn-plain btn-sm" disabled={!checked || !!busy} onClick={() => void act('beside')}>
                        放在草图旁边
                      </button>
                      <button className="btn-primary btn-sm" disabled={!checked || !!busy} onClick={() => void act('replace')}>
                        替换草图
                      </button>
                    </>
                  )}
                  {req.attachCardId && (
                    <button className="btn-primary btn-sm" disabled={!checked || !!busy} onClick={() => void act('attach')}>
                      设为本题题图
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </footer>
      </div>
    </div>
  );
}
