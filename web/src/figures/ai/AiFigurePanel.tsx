// 「AI 生图」：支持两种生图方式：
// 1. 规则矢量图（默认）：模型输出结构化绘图描述（JSON），本机校验并精确渲染（适合几何、函数、坐标、电路）；
// 2. 生图模型：调用已配置的专用图像生成模型直出高清插画（适合实验装置、实物情境、立体场景与多学科配图）。
// 两种方式都经老师预览、调尺寸、勾选核对后，统一存为本机 PNG 资源挂到题卡上。
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ApiFailure, friendlyHint, generateFigure, generateImageFigure, type FigureResponse, type ImageFigureAspect } from '../../ai/api';
import { showModelError } from '../../ui/ModelErrorDialog';
import type { FigureRef } from '../../ai/types';
import type { QuestionCard } from '../../cards/types';
import { assetsVersion, getImageSource, subscribeAssets } from '../../images/assets';
import { uid } from '../../lib/id';
import { Icon } from '../../ui/icons';
import { SegGroup } from '../../ui/Segmented';
import { Select } from '../../ui/controls';
import { ui } from '../../ui/uiStore';
import type { ReasoningEffort } from '../../harness/api';
import { FigureImage } from '../FigureImage';
import { openFigureViewer } from '../FigureViewer';
import { assetDataUrl, createFigureAsset, dataUrlToCanvas } from '../figureAssets';
import { FigureSizeControl } from '../FigureSizeControl';
import { normalizeFigureScale } from '../model';
import {
  buildFigureRequest,
  candidateFromResponse,
  checkInstruction,
  figureTimings,
  FIGURE_INSTRUCTION_MAX,
  makeAiMeta,
  makeImageAiMeta,
  type FigureCandidate,
  type FigureTarget,
} from './aiFigure';
import { analyzeFigure, canExtendStem, figureAdditions, localFigure, type FigureSpec, type QuestionPart } from './dsl';
import { FigureSketch } from './FigureSketch';
import { FigureDrawingAnim } from './FigureDrawingAnim';
import { FigureTools } from './FigureTools';
import { renderFigureCanvas, type StemLayer } from './render';

type SpecOk = Extract<FigureCandidate, { ok: true }> & {
  engine: 'spec';
  timings: string;
  canvas: HTMLCanvasElement;
  instruction: string;
  at: number;
};

type ImageOk = {
  engine: 'image';
  canvas: HTMLCanvasElement;
  prompt: string;
  model: string;
  summary: string;
  instruction: string;
  at: number;
};

type Ok = SpecOk | ImageOk;

const FIGURE_EFFORT_OPTIONS: { value: ReasoningEffort | ''; label: string; hint?: string }[] = [
  { value: '', label: '跟随默认（快速）', hint: '服务端默认快速模式，本机代理通常落到 low' },
  { value: 'low', label: '低（low）' },
  { value: 'medium', label: '中（medium）' },
  { value: 'high', label: '高（high）' },
  { value: 'xhigh', label: '超高（xhigh）' },
  { value: 'max', label: '最高（max）' },
  { value: 'ultra', label: '极限（ultra）' },
  { value: 'none', label: '关闭思考（none）', hint: '部分代理会映射为 low' },
  { value: 'auto', label: '自动（不发送）', hint: '由模型或网关决定' },
];

function effortHint(effort: ReasoningEffort | ''): string {
  if (!effort) return '当前跟随服务端默认快速模式';
  if (effort === 'none') return '请求关闭思考；部分代理会落到 low';
  if (effort === 'auto') return '不发送 reasoning_effort，由模型或网关决定';
  return `发送 reasoning_effort: ${effort}`;
}

interface Props {
  card: QuestionCard;
  parentFigures?: { ref: FigureRef; label: string }[];
  target: FigureTarget;
  /** 多小问题：只生成这一问的解析图 */
  part?: QuestionPart;
  /** AI 是否可用（来自健康检查）；不可用时只显示原因，不发请求 */
  aiReady: { ok: boolean; reason?: string; detail?: string; kind?: 'config' | 'net' | 'auth'; imageModel?: string | null };
  onAttach: (target: FigureTarget, ref: FigureRef, part?: QuestionPart) => void;
  onCancel: () => void;
  notify: (m: string, k?: 'info' | 'error') => void;
}

function renderSafely(spec: FigureSpec, stem?: StemLayer): HTMLCanvasElement | string {
  try {
    return renderFigureCanvas(spec, undefined, stem);
  } catch (e) {
    return `渲染失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

export function AiFigurePanel({ card, parentFigures = [], target, part, aiReady, onAttach, onCancel, notify }: Props) {
  const q = card.question;
  const current = target === 'stem' ? q.figure?.image : part ? q.explanationFigures?.find((e) => e.key === part.key)?.figure : q.explanationFigure;
  const stem = target === 'explanation' ? q.figure?.image : undefined;
  const [engine, setEngine] = useState<'spec' | 'image'>(() => (part ? 'spec' : current?.ai?.engine === 'image' && !stem?.ai?.spec ? 'image' : 'spec'));
  const [useStem, setUseStem] = useState(true);
  const stemBase = engine === 'spec' && useStem ? stem?.ai?.spec : undefined;
  useSyncExternalStore(subscribeAssets, assetsVersion);
  const source = stemBase && stem ? getImageSource(stem.assetId).source : undefined;
  const layer = stemBase && source ? { spec: stemBase, image: source } : undefined;
  const existing = current?.ai?.spec;
  const baseSpec = stemBase && existing && !figureAdditions(stemBase, existing) ? undefined : existing;
  const [sketchData, setSketch] = useState<string>();
  const [selectedParent, setParentId] = useState<string>();
  const sketch = stemBase ? undefined : sketchData;
  const parentId = stemBase ? undefined : selectedParent;
  const parent = parentFigures.find(c => c.ref.assetId === parentId);
  const parentSpec = engine === 'spec' ? parent?.ref.ai?.spec : undefined;
  const [aspect, setAspect] = useState<ImageFigureAspect>('4:3');
  const [instruction, setInstruction] = useState('');
  const [effort, setEffort] = useState<ReasoningEffort | ''>('');
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState<null | 'gen' | 'save'>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Ok | null>(null);
  const [scale, setScale] = useState(() => normalizeFigureScale(current?.scale ?? (stemBase ? stem?.scale : undefined)));
  const [checked, setChecked] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const chk = checkInstruction(instruction, target);
  const prevSpec = result?.engine === 'spec' ? result.spec : baseSpec;
  const imageModelName = aiReady.imageModel ?? null;
  const local = engine === 'spec' && !part && !parentId && sketch === undefined && !instruction.trim()
    ? localFigure(buildFigureRequest(card, target, { requestId: '', instruction, stemBase }))
    : undefined;
  const canRunSpec = aiReady.ok || !!local;
  const canRunImage = Boolean(imageModelName) && aiReady.kind !== 'net' && aiReady.kind !== 'auth';
  const canRun = (!stemBase || (!!layer && canExtendStem(stemBase))) &&
    (parentId ? !!parent : sketch !== '') && (engine === 'image' ? canRunImage : canRunSpec);

  const resetPreview = () => {
    setResult(null);
    setChecked(false);
    setError(null);
  };

  const switchEngine = (next: 'spec' | 'image') => {
    if (busy || next === engine || (part && next === 'image')) return;
    setEngine(next);
    resetPreview();
  };

  const run = async (mode: 'fresh' | 'adjust') => {
    if (!canRun || busy || chk.errors.length) return;
    if (engine === 'spec' && mode === 'adjust' && !instruction.trim()) {
      setError('请先写一句调整要求，例如「把点 D 标在 BC 中点」「去掉网格」「x 轴范围到 6」。');
      return;
    }
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setBusy('gen');
    setProgress('正在准备绘图资料…');
    setChecked(false);
    setError(null);
    try {
      let referenceImage = sketch;
      if (parent) {
        referenceImage = parentSpec ? undefined : await assetDataUrl(parent.ref.assetId) ?? undefined;
        if (ac.signal.aborted) return;
        if (!parentSpec && !referenceImage) throw new Error('无法读取父图，请重新挂图或取消勾选「参考父图」。');
      }
      const referenceKind = parent ? 'parent' as const : undefined;
      if (engine === 'image') {
        const base = buildFigureRequest(card, target, { requestId: uid('ig'), instruction });
        setProgress('正在等待生图模型返回图片…');
        const res = await generateImageFigure(
          {
            requestId: base.requestId,
            target: base.target,
            question: base.question,
            subject: base.subject,
            grade: base.grade,
            figureConditions: base.figureConditions,
            instruction: base.instruction,
            aspect,
            referenceImage,
            referenceKind,
          },
          ac.signal,
        );
        if (ac.signal.aborted) return;
        setProgress('正在读取图片…');
        const canvas = await dataUrlToCanvas(res.imageDataUrl);
        if (ac.signal.aborted) return;
        setResult({
          engine: 'image',
          canvas,
          prompt: res.prompt,
          model: res.model,
          summary: res.summary,
          instruction,
          at: Date.now(),
        });
      } else {
        const previous = mode === 'adjust' ? prevSpec : undefined;
        const input = buildFigureRequest(card, target, { requestId: uid('fg'), instruction, previous, stemBase, part, effort: effort || undefined });
        setProgress('正在提交绘图请求…');
        const res: FigureResponse = mode === 'fresh' && local ? local
          : await generateFigure({ ...input, referenceImage, referenceKind, parentSpec }, ac.signal, setProgress);
        if (ac.signal.aborted) return;
        setProgress('正在本机校验并绘制…');
        const started = performance.now();
        const c = candidateFromResponse(res, q, target);
        if (!c.ok) {
          setError(c.message);
          return;
        }
        const canvas = renderSafely(c.spec, layer);
        if (typeof canvas === 'string') {
          setError(canvas);
          return;
        }
        setResult({ ...c, engine: 'spec', canvas, instruction, at: Date.now(), timings: figureTimings(res.timing, started) });
      }
    } catch (e) {
      if (ac.signal.aborted || (e instanceof ApiFailure && e.code === 'ABORTED')) return;
      const f = e instanceof ApiFailure ? e : new ApiFailure('ERROR', e instanceof Error ? e.message : String(e));
      setError(`${f.message}${friendlyHint(f.code) ? ' ' + friendlyHint(f.code) : ''}`);
      showModelError({ task: engine === 'image' ? 'AI 生图配图' : 'AI 矢量配图', error: f });
    } finally {
      if (abort.current === ac) {
        abort.current = null;
        setBusy(null);
      }
    }
  };

  const accept = async () => {
    if (!result || !checked || busy) return;
    setBusy('save');
    try {
      const check = result.engine === 'spec' ? analyzeFigure(result.spec, { target, givenText: q.stem }) : undefined;
      if (check?.errors.length) {
        setChecked(false);
        return setError(check.errors.join('；'));
      }
      const ref = await createFigureAsset(result.canvas, { origin: 'ai', originRef: card.id });
      if (result.engine === 'image') {
        ref.ai = makeImageAiMeta({ prompt: result.prompt, model: result.model, summary: result.summary }, target, result.instruction, result.at, Date.now());
      } else {
        ref.ai = makeAiMeta({ ...result, issues: check!.issues }, target, result.instruction, result.at, Date.now());
      }
      if (scale !== 1) ref.scale = scale;
      onAttach(target, ref, part);
    } catch (e) {
      notify(`挂图失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const strict = result?.engine === 'spec' ? result.issues.filter((i) => i.level === 'strict') : [];
  const info = result?.engine === 'spec' ? result.issues.filter((i) => i.level === 'info') : [];
  const what = target === 'stem' ? '题图' : part ? `${part.label}解析图` : '解析图';
  const editable = result?.engine === 'spec' ? result : !result && engine === 'spec' && baseSpec ? current?.ai : undefined;

  return (
    <div className="fig-ai">
      <div className="sec-head">
        <h3>AI 生图 · {what}</h3>
        <button
          className="link-btn"
          onClick={() => {
            abort.current?.abort();
            onCancel();
          }}
        >
          取消
        </button>
      </div>

      <div className="fig-engine-bar">
        <SegGroup aria-label="生图方式">
          <button type="button" className={engine === 'spec' ? 'is-on' : ''} disabled={!!busy} onClick={() => switchEngine('spec')}>
            规则矢量图
          </button>
          {!part && (
            <button type="button" className={engine === 'image' ? 'is-on' : ''} disabled={!!busy} onClick={() => switchEngine('image')}>
              生图模型
            </button>
          )}
        </SegGroup>
        {engine === 'image' && imageModelName && (
          <span className="fig-engine-pill" title={`当前生图模型：${imageModelName}`}>
            <strong>{imageModelName}</strong>
            <button type="button" className="link-btn" onClick={() => ui.openSettings('models')}>
              更换
            </button>
          </span>
        )}
      </div>

      {engine === 'spec' && !local && (
        <div className="fig-effort-row">
          <span className="muted small">模型思考强度</span>
          <Select
            ariaLabel="模型思考强度"
            value={effort}
            options={FIGURE_EFFORT_OPTIONS}
            onChange={(v) => {
              setEffort(v);
              resetPreview();
            }}
            disabled={!!busy}
            size="sm"
            title="规则矢量图调用对话模型时发送的 reasoning_effort；默认跟随服务端快速模式"
          />
          <span className="muted small">{effortHint(effort)}</span>
        </div>
      )}

      <p className="muted small">
        {engine === 'spec' ? (
          <>
            {local ? '本题可在本机直接构造，无需发送题目。' : '由对话模型生成绘图描述，本机按规则绘制，无需配置生图模型。'}
            {target === 'stem' ? '题图只画题干条件，不画答案和辅助线。' : part ? `只生成${part.label}的解析标注，不会合并其他小问；解析图只进教师版和答案区。` : '解析图只进教师版和答案区，可画辅助线。'}
          </>
        ) : (
          <>
            调用已配置的生图模型直接绘制高清白底配图，适合实验装置、实物情境与多学科插画。
            {target === 'stem' ? '提示词会自动约束不泄露答案。' : '解析图模式允许绘制辅助线与过程标注。'}
          </>
        )}
      </p>

      {engine === 'spec' && !canRunSpec && (
        <div className="notice warn small">
          <b>{aiReady.reason ?? 'AI 服务不可用'}</b>
          {aiReady.detail && <p>{aiReady.detail}</p>}
        </div>
      )}

      {engine === 'image' && !imageModelName && (
        <div className="notice info small">
          <b>尚未配置专用生图模型</b>
          <div className="actions" style={{ marginTop: 6 }}>
            <button type="button" className="btn-primary btn-sm" onClick={() => ui.openSettings('models')}>
              去配置生图模型
            </button>
          </div>
        </div>
      )}

      {engine === 'image' && imageModelName && (aiReady.kind === 'net' || aiReady.kind === 'auth') && (
        <div className="notice warn small">
          <b>{aiReady.reason ?? 'AI 服务不可用'}</b>
          {aiReady.detail && <p>{aiReady.detail}</p>}
        </div>
      )}

      {engine === 'image' && imageModelName && (
        <div className="fig-aspect-row">
          <span className="muted small">画幅比例</span>
          <SegGroup aria-label="画幅比例">
            {(['4:3', '1:1', '16:9'] as const).map((a) => (
              <button key={a} type="button" className={aspect === a ? 'is-on' : ''} disabled={!!busy} onClick={() => setAspect(a)}>
                {a === '4:3' ? '4:3 横图' : a === '1:1' ? '1:1 方图' : '16:9 宽图'}
              </button>
            ))}
          </SegGroup>
        </div>
      )}

      {engine === 'spec' && stem && !stem.ai?.spec && (
        <p className="notice warn small">当前题图没有可复用的矢量绘图描述。重新绘制的解析图可能与题图不同。</p>
      )}
      {engine === 'spec' && stem?.ai?.spec && (
        <div className="figure-sketch">
          <label>
            <input type="checkbox" checked={useStem} disabled={!!busy} onChange={e => {
              setUseStem(e.target.checked);
              resetPreview();
            }} />
            锁定本题题图，只添加解析标注
          </label>
          {stemBase ? <>
            <FigureImage assetId={stem.assetId} width={stem.width} height={stem.height} maxH={150} label="本题题图" ai={stem.ai} clickToZoom />
            {canExtendStem(stemBase) ? (
              <p className="muted small">保留原图的相对位置、比例和标注，只在副本上添加解析。{stemBase.kind === 'diagram' && '新增点超出画幅时自动补白。'}请核对新增标注。</p>
            ) : (
              <p className="notice warn small">数轴和统计图暂不支持原图标注。取消锁定后可以另画解析图。</p>
            )}
          </> : <p className="notice warn small">已取消锁定，重新绘制的解析图可能与题图不同。</p>}
        </div>
      )}
      {!stemBase && (parentFigures.length > 0 || parentId) && (
        <div className="figure-sketch">
          <label>
            <input type="checkbox" checked={!!parentId} disabled={!!busy} onChange={e => {
              setParentId(e.target.checked ? parentFigures[0]?.ref.assetId : undefined);
              setError(null);
              setChecked(false);
            }} />
            参考父图 <span className="muted small">沿用构图，按本题条件重画</span>
          </label>
          {parentId && (parent ? <>
            {parentFigures.length > 1 && (
              <select className="field" aria-label="选择父图" value={parentId} disabled={!!busy}
                onChange={e => { setParentId(e.target.value); setError(null); setChecked(false); }}>
                {parentFigures.map(c => <option key={c.ref.assetId} value={c.ref.assetId}>{c.label}</option>)}
              </select>
            )}
            <FigureImage assetId={parentId} width={parent.ref.width} height={parent.ref.height} maxH={150} label={parent.label} ai={parent.ref.ai} clickToZoom />
            <p className="muted small">生成时将发送本题和{parentSpec ? '父图的绘图描述' : '所选父图'}，不发送手绘草图。请核对新图的数值和标注。</p>
          </> : <p className="notice warn small">父图已变更，请取消勾选后重新选择。</p>)}
        </div>
      )}
      <div hidden={!!stemBase || !!parentId}>
        <FigureSketch engine={engine} disabled={!!busy || !!stemBase || !!parentId} onChange={setSketch} />
      </div>

      {busy === 'gen' ? (
        <FigureDrawingAnim message={progress} engine={engine} onStop={() => abort.current?.abort()} />
      ) : result ? (
        <div className="fig-ai-preview">
          <PreviewCanvas
            canvas={result.canvas}
            scale={scale}
            spec={result.engine === 'spec' ? result.spec : undefined}
            stemSpec={result.engine === 'spec' ? stemBase : undefined}
            engine={result.engine}
            title={`${what} · 生成预览`}
            note={result.summary}
          />
          <FigureSizeControl value={scale} onChange={setScale} disabled={!!busy} label={`${what}尺寸`} />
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
                <div className="small">
                  <span className="muted">AI 作图时的取舍：</span>
                  <ul className="fig-ai-list">
                    {result.assumptions.map((a, i) => (
                      <li key={i}>{a}</li>
                    ))}
                  </ul>
                </div>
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
        </div>
      ) : engine === 'spec' && baseSpec ? (
        <p className="muted small">写一句调整要求后点「按要求调整」，可修改{stemBase ? '已有解析标注' : '当前的 AI 图'}。</p>
      ) : null}

      {editable?.spec && (!stemBase || layer) && busy !== 'gen' && (
        <FigureTools spec={editable.spec} stem={layer} context={{ target, givenText: q.stem }} disabled={!!busy} existing={!result}
          onChange={(spec, canvas, issues) => {
            setResult({ ok: true, engine: 'spec', spec, canvas, issues, at: Date.now(),
              summary: editable.summary, assumptions: editable.assumptions, instruction: editable.instruction ?? '', timings: '本机编辑 · 未调用模型' });
            setChecked(false);
            setError(null);
          }} />
      )}
      <label className="field-label small">
        {engine === 'image' ? '画面与风格要求（可选，一句话）' : result || baseSpec ? '调整要求（可选，一句话）' : '补充要求（可选）'}
        <textarea
          className="field"
          rows={2}
          maxLength={FIGURE_INSTRUCTION_MAX}
          value={instruction}
          disabled={!!busy}
          placeholder={
            engine === 'image'
              ? '例如：简约黑白线条试卷插画；俯视图视角；画出烧杯、酒精灯与温度计；不要文字标注。请勿填写学生姓名等个人信息'
              : stemBase
                ? '例如：用虚线连接 A、B 两点，或在 A 点画竖直向下的箭头并标注 G。请勿填写个人信息'
                : '例如：把 D 画在 BC 的中点；x 轴范围到 6；去掉网格；标出 ∠B 的度数（只能标题干给出的）。请勿填写学生姓名等个人信息'
          }
          onChange={(e) => setInstruction(e.target.value)}
        />
      </label>
      {chk.errors.map((m) => (
        <span key={m} className="notice error small">
          {m}
        </span>
      ))}
      {chk.notes.map((m) => (
        <span key={m} className="notice info small">
          {m}
        </span>
      ))}
      {error && <div className="notice error small">{error}</div>}

      <div className="actions">
        <button className="btn-primary btn-sm" disabled={!canRun || !!busy || chk.errors.length > 0} onClick={() => void run('fresh')}>
          {busy === 'gen' ? (
            <>
              <span className="spinner on-dark" /> 正在生成…
            </>
          ) : parent ? (
            '参考父图生成'
          ) : sketch !== undefined ? (
            engine === 'image' ? '参考草图生成' : '识别并精修草图'
          ) : stemBase ? (
            part ? `生成${part.label}解析` : local ? '在题图上生成解析（本机）' : '在题图上生成解析'
          ) : local ? (
            '本机绘制'
          ) : result ? (
            '重新生成'
          ) : engine === 'image' ? (
            '用生图模型生成'
          ) : (
            '生成'
          )}
        </button>
        {engine === 'spec' && (result?.engine === 'spec' || baseSpec) && (
          <button className="btn-plain btn-sm" disabled={!canRun || !!busy || chk.errors.length > 0 || !instruction.trim()} onClick={() => void run('adjust')}>
            按要求调整
          </button>
        )}
      </div>

      {result && (
        <>
          <label className="review-check">
            <input type="checkbox" checked={checked} disabled={!!busy} onChange={(e) => setChecked(e.target.checked)} />
            {target === 'stem'
              ? '我已核对：图上的内容、数值与标注都与题干一致，且没有泄露答案或题干未给出的条件'
              : '我已核对：图与解析一致'}
          </label>
          <div className="actions">
            <button className="btn-primary btn-sm" disabled={!checked || !!busy} onClick={() => void accept()}>
              {busy === 'save' ? '正在保存…' : `采用为${what}`}
            </button>
            <span className="muted small">{current ? `会替换当前${what}（旧图保留在版本历史中）` : ''}</span>
          </div>
        </>
      )}
    </div>
  );
}

function PreviewCanvas({
  canvas,
  scale = 1,
  spec,
  stemSpec,
  engine,
  title,
  note,
}: {
  canvas: HTMLCanvasElement;
  scale?: number;
  spec?: FigureSpec;
  stemSpec?: FigureSpec;
  engine: 'spec' | 'image';
  title: string;
  note?: string;
}) {
  const s = normalizeFigureScale(scale);
  const maxH = Math.round(240 * s);
  const ratio = canvas.width > 0 && canvas.height > 0 ? canvas.width / canvas.height : 4 / 3;
  const maxWidth = s < 1 ? `min(${Math.round(maxH * ratio)}px, ${Math.round(s * 100)}%)` : `${Math.round(maxH * ratio)}px`;
  const open = () => openFigureViewer({ title, spec, stemSpec, canvas, engine, width: canvas.width, height: canvas.height, note });
  return (
    <div className="fig-preview-wrap" style={{ width: maxWidth, maxWidth: '100%' }}>
      <canvas
        className="fig-ai-canvas"
        style={{ maxWidth: '100%', maxHeight: maxH }}
        role="img"
        aria-label={`${title}（点击放大查看细节）`}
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
        {maxH >= 120 && <span>放大查看</span>}
      </button>
    </div>
  );
}
