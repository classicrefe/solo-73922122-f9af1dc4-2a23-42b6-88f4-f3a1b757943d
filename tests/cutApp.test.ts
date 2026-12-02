// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseWav } from '../src/wav';
import { buildExportPlan } from '../src/model';
import {
  buildSilenceAmbiguityOriginal,
  buildWavBuffer,
  deleteSegment,
  makePatternSamples,
  wavFile,
  CUT_SR,
} from './cut-helpers';

/**
 * 删节版换用的整页集成测试（jsdom，真实点击 / 真实 File / 真实 change 事件）：
 *  1. 连续静音 → 多个可行删口起点，列出完整范围，编辑选定后确认；
 *     剪稿按最新稿换算（接拢 / 移除 / 顺序 / 复用），旧下载撤下，新成片逐样点正确。
 *  2. 核对进行中改稿：确认时按最新剪稿换算。
 *  3. 核对中改选另一个删节版：旧会话作废。
 *  4. 更换别的原声：先前核对作废。
 *  5. 错选录音 / 非法格式：提示原因，原声、剪稿与已生成下载保留。
 */

beforeAll(() => {
  const noop = () => {};
  const fakeCtx = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'measureText') return () => ({ width: 10 });
        if (prop === 'canvas') return null;
        return noop;
      },
      set() {
        return true;
      },
    },
  );
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => fakeCtx,
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ width: 800, height: 168, top: 0, left: 0, right: 800, bottom: 168, x: 0, y: 0 }),
  });
  if (!('ResizeObserver' in globalThis)) {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (!('requestAnimationFrame' in globalThis)) {
    (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0) as unknown as number;
    (globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (id: number) =>
      clearTimeout(id);
  }
  if (!('scrollIntoView' in HTMLElement.prototype)) {
    (HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
  }
  URL.revokeObjectURL = vi.fn(() => {});
});

let createdUrls: string[] = [];
let blobMap: Map<string, Blob>;

beforeEach(() => {
  createdUrls = [];
  blobMap = new Map();
  URL.createObjectURL = vi.fn((obj: Blob | MediaSource) => {
    const url = `blob:test/${createdUrls.length + 1}`;
    createdUrls.push(url);
    if (obj instanceof Blob) blobMap.set(url, obj);
    return url;
  });
  (URL.revokeObjectURL as unknown as { mockClear?: () => void }).mockClear?.();
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

async function mountApp() {
  document.body.innerHTML = '<div id="app"></div>';
  vi.resetModules();
  const { App } = await import('../src/app');
  const app = new App(document.querySelector<HTMLElement>('#app')!);
  return { app, App };
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 6000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

function setValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function click(selector: string, root: ParentNode = document): HTMLElement {
  const node = root.querySelector<HTMLElement>(selector);
  if (!node) throw new Error(`找不到 ${selector}`);
  node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  return node;
}

async function loadOriginal(root: HTMLElement, file: File, nameHint?: string) {
  const input = root.querySelector<HTMLInputElement>('[data-testid="source-file-input"]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await waitFor(() => root.textContent?.includes('更换录音…'));
  if (nameHint) await waitFor(() => root.textContent?.includes(nameHint));
}

async function pickCut(root: HTMLElement, file: File) {
  const input = root.querySelector<HTMLInputElement>('[data-testid="cut-file-input"]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

async function addClip(root: HTMLElement, app: { getSnapshot: () => { doc: { clips: unknown[] } } }, start: string, end: string) {
  setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-start"]')!, start);
  setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-end"]')!, end);
  const before = app.getSnapshot().doc.clips.length;
  click('[data-testid="add-clip"]', root);
  await waitFor(() => app.getSnapshot().doc.clips.length === before + 1);
}

async function addMute(root: HTMLElement, app: { getSnapshot: () => { doc: { mutes: unknown[] } } }, person: string, start: string, end: string) {
  setValue(root.querySelector<HTMLInputElement>('[data-testid="mute-person"]')!, person);
  setValue(root.querySelector<HTMLInputElement>('[data-testid="mute-start"]')!, start);
  setValue(root.querySelector<HTMLInputElement>('[data-testid="mute-end"]')!, end);
  const before = app.getSnapshot().doc.mutes.length;
  click('[data-testid="add-mute"]', root);
  await waitFor(() => app.getSnapshot().doc.mutes.length === before + 1);
}

async function readDownloadedWav(href: string): Promise<{ samples: Int16Array; sampleRate: number }> {
  const blob = blobMap.get(href);
  if (!blob) throw new Error(`没有为 ${href} 生成 Blob（现有 ${[...blobMap.keys()].join(', ')}）`);
  return parseWav(await blob.arrayBuffer());
}

/** 题目主场景：500ms 前缀 + 500ms 连续静音 + 500ms 后缀；从静音中删 2000 零样点。 */
function headlineFiles() {
  const orig = buildSilenceAmbiguityOriginal();
  const d = 2000;
  const cutSamples = deleteSegment(orig.samples, orig.prefix + 500, d);
  const origFile = wavFile(orig.samples, CUT_SR, '访谈原声.wav');
  const cutFile = wavFile(cutSamples, CUT_SR, '删节版-误录段已删.wav');
  return { orig, d, cutSamples, origFile, cutFile };
}

describe('删节版换用（整页）', () => {
  it('连续静音产生多个可行删口：列出完整范围 → 选定 → 确认切换 → 剪稿换算 → 新成片逐样点正确，旧下载撤下', async () => {
    const { app } = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    const { origFile, cutFile } = headlineFiles();

    await loadOriginal(root, origFile, '访谈原声.wav');
    expect(app.getSnapshot().source?.samples.length).toBe(66150);

    // 丰富剪稿：7 段（含删光段、跨口接拢段、复用）+ 2 处静音（含删光处）。
    await addClip(root, app, '0', '300'); // c1
    await addClip(root, app, '400', '700'); // c2 越过 k
    await addClip(root, app, '750', '800'); // c3 删口右侧
    await addClip(root, app, '680', '720'); // c4 残段
    await addClip(root, app, '690', '710'); // c5 整条在删段内
    await addClip(root, app, '600', '1000'); // c6 跨删口接拢
    click('[data-testid="duplicate-clip"]', root); // 复用 c1
    await waitFor(() => app.getSnapshot().doc.clips.length === 7);
    await addMute(root, app, '李四', '650', '750'); // m1 跨口
    await addMute(root, app, '王五', '695', '705'); // m2 删光

    // 先按旧稿生成一份下载，确认切换时被撤下。
    click('[data-testid="generate"]', root);
    const oldLink = await waitFor(() => root.querySelector<HTMLAnchorElement>('[data-testid="download"]'));
    const oldHref = oldLink.href;
    expect(app.getSnapshot().exportState.phase).toBe('ready');

    // 选择删节版 → 流式核对 → 完整范围 22050..42100，共 20051 个起点。
    await pickCut(root, cutFile);
    const rangeEl = await waitFor(() => root.querySelector<HTMLElement>('[data-testid="cut-range"]'));
    const rangeText = rangeEl.textContent ?? '';
    expect(rangeText).toContain('22,050');
    expect(rangeText).toContain('42,100');
    expect(rangeText).toContain('20,051');
    expect(rangeText).toContain('2,000');

    // 核对期间两个试听播放器都在，且改稿播放器引用本次文件的 blob。
    expect(root.querySelector('[data-testid="cut-audio-original"]')).not.toBeNull();
    const draftAudio = root.querySelector<HTMLAudioElement>('[data-testid="cut-audio-draft"]')!;
    expect(draftAudio.src).toMatch(/^blob:/);
    expect(draftAudio.src).not.toBe(app.getSnapshot().source?.audioUrl);

    // 滑块与数字框联动。
    const kInput = root.querySelector<HTMLInputElement>('[data-testid="cut-start-input"]')!;
    const kRange = root.querySelector<HTMLInputElement>('[data-testid="cut-start-range"]')!;
    kRange.value = '31000';
    kRange.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => kInput.value === '31000');
    expect(root.querySelector('[data-testid="cut-choice-readout"]')?.textContent).toContain('31,000');

    // 越界起点被拒绝并回退到当前选择。
    kInput.value = '99999';
    kInput.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => root.textContent?.includes('之间的整数样点'));
    expect(kInput.value).toBe('31000');

    // 选定 k=30000（区间内部）并确认。
    setValue(kInput, '30000');
    expect(app.getSnapshot().cut?.startChoice).toBe(30000);
    click('[data-testid="cut-confirm"]', root);

    await waitFor(() => app.getSnapshot().lastCut !== null);
    const snap = app.getSnapshot();
    expect(snap.source?.fileName).toBe('删节版-误录段已删.wav');
    expect(snap.source?.samples.length).toBe(64150);
    expect(snap.lastCut).toMatchObject({ startSample: 30000, deletedSamples: 2000, minStart: 22050, maxStart: 42100 });
    expect(snap.lastCut?.stats).toMatchObject({
      clipsBefore: 7, clipsAfter: 6, clipsRemoved: 1, clipsJoined: 1,
      mutesBefore: 2, mutesAfter: 1, mutesRemoved: 1, mutesJoined: 1,
    });
    // 面板回到未选择会话的空闲态。
    await waitFor(() => root.querySelector('[data-testid="cut-select"]') !== null);
    expect(root.querySelector('[data-testid="cut-confirm"]')).toBeNull();
    // 旧下载入口已撤下（DOM 入口、控制器状态与 blob URL 撤销三者一致）。
    expect(root.querySelector('[data-testid="download"]')).toBeNull();
    expect(snap.exportState.downloadUrl).toBeNull();
    expect(snap.exportState.phase).toBe('idle');
    const revokeCalls = (URL.revokeObjectURL as unknown as { mock?: { calls: string[][] } }).mock?.calls ?? [];
    expect(revokeCalls.flat()).toContain(oldHref);
    expect(root.textContent).toContain('已切换到删节版');
    expect(root.textContent).toContain('删口起点 k=30,000');
    expect(root.textContent).toContain('删节版-误录段已删.wav');

    // 用切换后的最新剪稿生成成片，并与独立参考渲染逐样点比对下载的 WAV。
    click('[data-testid="generate"]', root);
    const newLink = await waitFor(() => root.querySelector<HTMLAnchorElement>('[data-testid="download"]'));
    const parsed = await readDownloadedWav(newLink.href);

    const source = snap.source!;
    const plan = buildExportPlan(snap.doc, {
      sampleRate: source.sampleRate,
      lengthSamples: source.samples.length,
      durationMs: source.durationMs,
    });
    expect(plan.segments).toEqual([
      { startSample: 0, endSample: 13230 },
      { startSample: 17640, endSample: 30000 },
      { startSample: 31075, endSample: 33280 },
      { startSample: 29988, endSample: 30000 },
      { startSample: 26460, endSample: 42100 },
      { startSample: 0, endSample: 13230 },
    ]);
    expect(plan.muteSpans).toEqual([{ startSample: 28665, endSample: 31075 }]);
    expect(parsed.samples.length).toBe(plan.totalSamples); // 56677

    const reference = new Int16Array(plan.totalSamples);
    let w = 0;
    for (const seg of plan.segments) {
      for (let i = seg.startSample; i < seg.endSample; i++) {
        const muted = plan.muteSpans.some((m) => i >= m.startSample && i < m.endSample);
        reference[w++] = muted ? 0 : source.samples[i];
      }
    }
    expect(Array.from(parsed.samples)).toEqual(Array.from(reference));
    // 跨删口接拢后的边界值：复用段首样点与 c2 首样点。
    expect(parsed.samples[0]).toBe(1000);
    expect(parsed.samples[43447]).toBe(1000);
    expect(parsed.samples[13230]).toBe(1140);
  }, 30000);

  it('核对进行中改稿：确认时按最新剪稿换算（700ms 终点）', async () => {
    const { app, App } = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    const o = makePatternSamples(2000);
    const cut = deleteSegment(o, 1000, 500); // 唯一可行起点 k=1000
    await loadOriginal(root, wavFile(o, CUT_SR, '周期访谈.wav'), '周期访谈.wav');
    await addClip(root, app, '0', '500');

    App.cutVerifyDelayMs = 250; // 放大核对窗口
    await pickCut(root, wavFile(cut, CUT_SR, '周期-删段.wav'));
    await waitFor(() => root.querySelector<HTMLElement>('[data-testid="cut-status"]')?.textContent?.includes('正在分块'));

    // 核对中把唯一选段终点从 500ms 改成 700ms。
    const endInput = root.querySelectorAll<HTMLInputElement>('.clip-card .clip-nums input')[1];
    setValue(endInput, '700');
    await waitFor(() => app.getSnapshot().doc.clips[0].sourceEndMs === 700);

    await waitFor(() => root.querySelector('[data-testid="cut-confirm"]'));
    expect(app.getSnapshot().cut?.status).toBe('ready');
    expect(app.getSnapshot().cut?.result?.minStart).toBe(1000);

    click('[data-testid="cut-confirm"]', root);
    await waitFor(() => app.getSnapshot().lastCut !== null);
    App.cutVerifyDelayMs = 0;

    const snap = app.getSnapshot();
    const source = snap.source!;
    const plan = buildExportPlan(snap.doc, {
      sampleRate: source.sampleRate,
      lengthSamples: source.samples.length,
      durationMs: source.durationMs,
    });
    // 最新稿 [0,700ms) → 旧样点 [0,30870)，跨删口 [1000,1500) 接拢 → 新稿 [0,30370)。
    expect(plan.segments[0]).toEqual({ startSample: 0, endSample: 30370 });
    expect(snap.lastCut?.stats.clipsJoined).toBe(1);
  });

  it('核对中改选另一个删节版：旧会话作废，只发布新会话结果', async () => {
    const { app, App } = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    const orig = buildSilenceAmbiguityOriginal({ prefixMs: 400, silenceMs: 400, suffixMs: 400 });
    await loadOriginal(root, wavFile(orig.samples, CUT_SR, '原声.wav'), '原声.wav');

    App.cutVerifyDelayMs = 300;
    const cutA = deleteSegment(orig.samples, orig.prefix + 100, 800);
    const cutB = deleteSegment(orig.samples, orig.prefix + 200, 1600);
    await pickCut(root, wavFile(cutA, CUT_SR, '删节A.wav'));
    await waitFor(() => app.getSnapshot().cut?.status === 'checking');

    // 核对未完成时改选 B。
    await pickCut(root, wavFile(cutB, CUT_SR, '删节B.wav'));
    await waitFor(() => app.getSnapshot().cut?.fileName === '删节B.wav');
    const range = await waitFor(() => root.querySelector<HTMLElement>('[data-testid="cut-range"]'));
    // cutB：p=L=17640，d=1600 → 可行范围 [17640, 33680]，删除 1600 样点。
    const rangeText = range.textContent ?? '';
    expect(rangeText).toContain('17,640');
    expect(rangeText).toContain('33,680');
    expect(rangeText).toContain('1,600');
    expect(app.getSnapshot().cut?.result?.deletedSamples).toBe(1600);
    expect(root.querySelector('[data-testid="cut-reason"]')).toBeNull();
    App.cutVerifyDelayMs = 0;
  });

  it('已换别的原声：先前核对作废，面板回到选择态', async () => {
    const { app } = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    const orig = buildSilenceAmbiguityOriginal();
    const cut = deleteSegment(orig.samples, orig.prefix + 500, 2000);
    await loadOriginal(root, wavFile(orig.samples, CUT_SR, '原声A.wav'), '原声A.wav');
    await pickCut(root, wavFile(cut, CUT_SR, '删节A.wav'));
    await waitFor(() => root.querySelector('[data-testid="cut-confirm"]'));

    // 通过主入口换入另一段原声（现有规则会清空剪稿）。
    const other = makePatternSamples(1000);
    await loadOriginal(root, wavFile(other, CUT_SR, '原声B-全新录音.wav'));
    await waitFor(() => app.getSnapshot().source?.fileName === '原声B-全新录音.wav');
    expect(app.getSnapshot().cut).toBeNull();
    expect(app.getSnapshot().lastCut).toBeNull();
    await waitFor(() => root.querySelector('[data-testid="cut-select"]'));
    expect(root.querySelector('[data-testid="cut-confirm"]')).toBeNull();
  });

  it('错选录音与非法格式：显示具体原因，保留原声、剪稿与旧下载', async () => {
    const { app } = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    const orig = buildSilenceAmbiguityOriginal();
    await loadOriginal(root, wavFile(orig.samples, CUT_SR, '原声-保留.wav'), '原声-保留.wav');
    await addClip(root, app, '0', '500');

    // 先有一份可下载成片。
    click('[data-testid="generate"]', root);
    const link = await waitFor(() => root.querySelector<HTMLAnchorElement>('[data-testid="download"]'));
    const preservedHref = link.href;

    // 1) 合法 WAV 但不是「删一段」的结果（错选录音）。
    const wrong = new Int16Array(52920);
    let seed = 7;
    for (let i = 0; i < wrong.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      wrong[i] = (seed % 2001) - 1000;
    }
    await pickCut(root, wavFile(wrong, CUT_SR, '错选的另一场录音.wav'));
    const reason1 = await waitFor(() => root.querySelector<HTMLElement>('[data-testid="cut-reason"]'));
    expect(reason1.textContent).toContain('逐样点核对未通过');

    // 2) 立体声。
    await pickCut(root, new File([buildWavBuffer({ channels: 2, sampleCount: 1000 })], '立体声.wav', { type: 'audio/wav' }));
    const reason2 = await waitFor(() => root.querySelector<HTMLElement>('[data-testid="cut-reason"]'));
    expect(reason2.textContent).toContain('单声道');

    // 3) 采样率不同。
    await pickCut(root, new File([buildWavBuffer({ sampleRate: 22050, sampleCount: 22050 })], '低采样.wav', { type: 'audio/wav' }));
    const reason3 = await waitFor(() => root.querySelector<HTMLElement>('[data-testid="cut-reason"]'));
    expect(reason3.textContent).toContain('采样率');

    // 4) 非标准 44 字节头布局（data 后带尾随块）。
    await pickCut(root, new File([buildWavBuffer({ sampleCount: 44100, trailingBytes: 12 })], '带附加块.wav', { type: 'audio/wav' }));
    const reason4 = await waitFor(() => root.querySelector<HTMLElement>('[data-testid="cut-reason"]'));
    expect(reason4.textContent).toContain('标准 44 字节头');

    // 全过程中原声、剪稿、下载均保留。
    const snap = app.getSnapshot();
    expect(snap.source?.fileName).toBe('原声-保留.wav');
    expect(snap.source?.samples.length).toBe(orig.length);
    expect(snap.doc.clips).toHaveLength(1);
    expect(snap.exportState.phase).toBe('ready');
    expect(snap.exportState.downloadUrl).toBeTruthy();
    const stillThere = root.querySelector<HTMLAnchorElement>('[data-testid="download"]');
    expect(stillThere).not.toBeNull();
    expect(stillThere?.href).toBe(preservedHref);
    expect(root.querySelector('[data-testid="cut-confirm"]')).toBeNull();
  });
});
