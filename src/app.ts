import { computePeaks, type Peaks } from './peaks';
import { Timeline, type CutMarker } from './timeline';
import { loadSourceFile, type LoadedSource } from './audio';
import { parseWav } from './wav';
import {
  EditError,
  buildExportPlan,
  countMutedSamples,
  planDurationMs,
  validateSourceRange,
  type Clip,
  type EditDoc,
  type ExportPlan,
  type MuteRange,
  type PlanSource,
} from './model';
import { transformDocAcrossCut, type CutTransformStats } from './cut';
import {
  CutVerifyAborted,
  fileCutReader,
  verifyCutFile,
  type CutVerification,
} from './cutVerify';
import { ExportController, type ExportState } from './exportController';
import { renderPlanToWavAsync } from './render';
import { clear, el } from './dom';
import {
  formatBytes,
  formatDurationMs,
  formatMsValue,
  formatNumber,
  formatPercent,
  parseMsInput,
} from './format';

type FlashKind = '' | 'ok' | 'warn' | 'error';

interface FlashMessage {
  kind: FlashKind;
  text: string;
}

/** 一次删节版核对会话：从选择文件到确认 / 取消 / 被新原声作废。 */
interface CutSession {
  id: number;
  file: File;
  /** 改稿试听用 blob URL；确认切换时转作新原声的 audioUrl（不撤销）。 */
  url: string;
  /** 本次核对所依据的原声对象；原声被更换时会话必须作废。 */
  sourceRef: LoadedSource;
  status: 'checking' | 'ready' | 'failed';
  result: CutVerification | null;
  error: string | null;
  /** 编辑选定的删口起点 k（样点号）。 */
  startChoice: number;
  abort: AbortController;
  /** url 是否已随切换转移给新原声（转移后不得 revoke）。 */
  urlTransferred: boolean;
}

/** 最近一次成功切换的摘要，供自动化检查 / 调试读取。 */
interface LastCutSummary {
  fileName: string;
  startSample: number;
  deletedSamples: number;
  minStart: number;
  maxStart: number;
  stats: CutTransformStats;
}

function newId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `id-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}

function planSourceOf(source: LoadedSource): PlanSource {
  return {
    sampleRate: source.sampleRate,
    lengthSamples: source.samples.length,
    durationMs: source.durationMs,
  };
}

export class App {
  private root: HTMLElement;
  private source: LoadedSource | null = null;
  private peaks: Peaks | null = null;
  private doc: EditDoc = { clips: [], mutes: [] };
  private selection: { startMs: number; endMs: number } | null = null;
  private flash: FlashMessage | null = null;
  private lastPublishedRevision: number | null = null;
  /** 自动化自测用的额外停顿钩子；正常运行时为 null。 */
  static renderDelayMs: number | null = null;
  private preview: { clipId: string; endMs: number } | null = null;
  private peakGeneration = 0;

  private exportCtl = new ExportController();

  /* 删节版核对 / 切换状态 */
  private cutSession: CutSession | null = null;
  private cutSessionSeq = 0;
  private lastCutSummary: LastCutSummary | null = null;
  /** 自动化自测用：给流式核对的每个分块让出插入延迟，制造「核对中改稿」窗口。 */
  static cutVerifyDelayMs: number | null = null;
  private cutPanel!: HTMLElement;
  private cutBody!: HTMLElement;
  private cutFileInput!: HTMLInputElement;
  private cutProgressEl: HTMLElement | null = null;
  private cutStartInput: HTMLInputElement | null = null;
  private cutStartRange: HTMLInputElement | null = null;
  private cutChoiceReadout: HTMLElement | null = null;
  /** 确认切换的异步提交闸门，防止双击导致重复提交。 */
  private cutConfirmInProgress = false;

  private fileInput!: HTMLInputElement;
  private flashEl!: HTMLElement;
  private badgeEl!: HTMLElement;
  private sourceBody!: HTMLElement;
  private timelinePanel!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private timeline: Timeline | null = null;
  private axisStart!: HTMLElement;
  private axisEnd!: HTMLElement;
  private hoverReadout!: HTMLElement;
  private audio!: HTMLAudioElement;
  private selectionStartInput!: HTMLInputElement;
  private selectionEndInput!: HTMLInputElement;
  private selectionInfo!: HTMLElement;
  private clipsBody!: HTMLElement;
  private clipCountBadge!: HTMLElement;
  private mutesBody!: HTMLElement;
  private muteCountBadge!: HTMLElement;
  private mutePersonInput!: HTMLInputElement;
  private muteStartInput!: HTMLInputElement;
  private muteEndInput!: HTMLInputElement;
  private exportBody!: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;
    this.buildShell();
    this.exportCtl.subscribe((state) => this.updateExportState(state));
    this.renderAll();
  }

  /* ============================ 外壳 ============================ */

  private buildShell(): void {
    clear(this.root);
    const header = el(
      'header',
      { class: 'topbar' },
      el(
        'div',
        {},
        el('h1', { text: '口述史录音剪辑' }),
        el('p', {
          class: 'sub',
          text: '载入原声 · 核对并换用删节版（选定删口）· 按起止毫秒选段 · 调序裁短 · 人名静音遮盖 · 导出成片 WAV',
        }),
      ),
      el('div', { class: 'row' }, (this.badgeEl = el('span', { class: 'badge', text: '未载入录音' }))),
    );

    this.flashEl = el('div', { class: 'stack', style: 'margin-bottom:12px' });
    this.flashEl.setAttribute('aria-live', 'polite');

    this.fileInput = el('input', {
      type: 'file',
      accept: 'audio/wav,.wav,audio/x-wav',
      style: 'display:none',
      'data-testid': 'source-file-input',
    });
    this.fileInput.addEventListener('change', () => {
      const file = this.fileInput.files?.[0];
      if (file) void this.handleFile(file);
      this.fileInput.value = '';
    });

    this.buildCutPanel();

    const sourcePanel = el(
      'section',
      { class: 'panel', 'aria-labelledby': 'source-heading' },
      el(
        'div',
        { class: 'panel-head' },
        el('h2', { id: 'source-heading', text: '1 · 原声录音' }),
        el('span', { class: 'tiny faint', text: '单声道 PCM16 WAV · 44.1 / 48 kHz · 最长 1 小时' }),
      ),
      (this.sourceBody = el('div', { class: 'source-body' })),
    );

    const timelineBody = el('div', { class: 'stack' });
    this.canvas = el('canvas', { 'aria-label': '原声波形，可拖动框选毫秒区间' });
    const timelineWrap = el('div', { class: 'timeline-wrap' }, this.canvas);
    this.axisStart = el('span', { text: '0:00.000' });
    this.axisEnd = el('span', { text: '—' });
    this.hoverReadout = el('span', { class: 'mono tiny faint', text: '在波形上拖动可框选区间，单击可定位试听' });
    this.audio = el('audio', { controls: true, preload: 'metadata' });
    this.audio.addEventListener('timeupdate', () => {
      this.timeline?.setPlayhead(this.audio.currentTime * 1000);
    });
    this.audio.addEventListener('play', () => {
      if (!this.preview) this.timeline?.setHighlight(null);
      this.startPlayheadLoop();
    });
    this.audio.addEventListener('pause', () => this.stopPlayheadLoop());
    this.audio.addEventListener('ended', () => this.stopPlayheadLoop());

    this.selectionStartInput = el('input', { type: 'number', step: '1', min: '0', placeholder: '起点 ms', 'data-testid': 'selection-start' });
    this.selectionEndInput = el('input', { type: 'number', step: '1', min: '0', placeholder: '终点 ms', 'data-testid': 'selection-end' });
    this.selectionInfo = el('span', { class: 'tiny faint', text: '尚未选段' });
    const selectionRow = el(
      'div',
      { class: 'row' },
      el('span', { class: 'tiny muted', text: '选区（毫秒）' }),
      el('div', { style: 'width:130px' }, this.selectionStartInput),
      el('span', { class: 'faint', text: '→' }),
      el('div', { style: 'width:130px' }, this.selectionEndInput),
      el('button', {
        class: 'primary',
        text: '加入选段',
        'data-testid': 'add-clip',
        onclick: () => this.addClipFromSelection(),
      }),
      el('button', {
        class: 'small',
        text: '设为静音区间',
        onclick: () => this.prefillMuteFromSelection(),
      }),
      el('span', { class: 'spacer' }),
      this.selectionInfo,
    );

    const timelinePanel = el(
      'section',
      { class: 'panel', 'aria-labelledby': 'timeline-heading' },
      el(
        'div',
        { class: 'panel-head' },
        el('h2', { id: 'timeline-heading', text: '2 · 原声与静音区间' }),
        el(
          'div',
          { class: 'timeline-legend' },
          el('span', {}, el('i', { class: 'legend-swatch', style: 'background:#c4d6f5' }), '原声'),
          el('span', {}, el('i', { class: 'legend-swatch', style: 'background:#ff9d5c' }), '人名静音'),
          el('span', {}, el('i', { class: 'legend-swatch', style: 'background:#6aa9ff' }), '已选段'),
        ),
      ),
      timelineBody,
    );
    timelineBody.append(
      timelineWrap,
      el('div', { class: 'timeline-axis' }, this.axisStart, this.hoverReadout, this.axisEnd),
      this.audio,
      selectionRow,
    );
    this.timelinePanel = timelinePanel;
    this.timelinePanel.hidden = true;

    this.clipCountBadge = el('span', { class: 'badge', text: '0 段' });
    const clipsPanel = el(
      'section',
      { class: 'panel', 'aria-labelledby': 'clips-heading' },
      el(
        'div',
        { class: 'panel-head' },
        el('h2', { id: 'clips-heading', text: '3 · 成片选段' }),
        el('div', { class: 'row' }, this.clipCountBadge, el('span', { class: 'tiny faint', text: '按列表顺序拼接' })),
      ),
      (this.clipsBody = el('div', { class: 'clip-list' })),
    );

    this.muteCountBadge = el('span', { class: 'badge', text: '0 处' });
    this.mutePersonInput = el('input', { type: 'text', placeholder: '人名', maxlength: '40', 'data-testid': 'mute-person' });
    this.muteStartInput = el('input', { type: 'number', step: '1', min: '0', placeholder: '起点 ms', 'data-testid': 'mute-start' });
    this.muteEndInput = el('input', { type: 'number', step: '1', min: '0', placeholder: '终点 ms', 'data-testid': 'mute-end' });
    const muteAddRow = el(
      'div',
      { class: 'row', style: 'align-items:end;margin-bottom:10px' },
      el('label', { class: 'tiny muted', style: 'flex:1;min-width:90px' }, '人名', this.mutePersonInput),
      el('label', { class: 'tiny muted', style: 'width:110px' }, '起 ms', this.muteStartInput),
      el('label', { class: 'tiny muted', style: 'width:110px' }, '止 ms', this.muteEndInput),
      el('button', { text: '添加静音区间', 'data-testid': 'add-mute', onclick: () => this.addMute() }),
    );
    const mutesPanel = el(
      'section',
      { class: 'panel', 'aria-labelledby': 'mutes-heading' },
      el(
        'div',
        { class: 'panel-head' },
        el('h2', { id: 'mutes-heading', text: '4 · 人名静音区间' }),
        this.muteCountBadge,
      ),
      el('p', {
        class: 'tiny faint',
        style: 'margin-bottom:10px',
        text: '静音区间标在原声上，只影响遮盖区间内的样点；成片时长不变，同一段被多次取用时每次都遮盖。',
      }),
      muteAddRow,
      (this.mutesBody = el('div', { class: 'mute-list' })),
    );

    const exportPanel = el(
      'section',
      { class: 'panel export-panel', 'aria-labelledby': 'export-heading' },
      el(
        'div',
        { class: 'panel-head' },
        el('h2', { id: 'export-heading', text: '5 · 生成与下载' }),
        el('span', { class: 'tiny faint', text: '生成期间仍可改稿' }),
      ),
      (this.exportBody = el('div', { class: 'stack' })),
    );

    const grid = el('div', { class: 'grid-2' }, el('div', { class: 'stack' }, clipsPanel), el('div', { class: 'stack' }, mutesPanel));

    this.root.append(
      header,
      this.flashEl,
      sourcePanel,
      this.cutPanel,
      this.timelinePanel,
      grid,
      exportPanel,
      this.fileInput,
      this.cutFileInput,
    );

    this.timeline = new Timeline({
      canvas: this.canvas,
      durationMs: 1,
      sampleRate: 44100,
      peaks: computePeaksSyncEmpty(),
      onSelectRange: (start, end) => this.setSelection(start, end),
      onSeek: (ms) => this.seekTo(ms),
      onHover: (ms) => {
        this.hoverReadout.textContent = ms === null ? '在波形上拖动可框选区间，单击可定位试听' : `${formatMsValue(ms)} ms · ${formatDurationMs(ms)}`;
      },
    });

    this.selectionStartInput.addEventListener('change', () => this.normalizeSelectionInputs());
    this.selectionEndInput.addEventListener('change', () => this.normalizeSelectionInputs());

    // 规格区支持直接拖入新文件；只注册一次，避免重复渲染后叠加监听。
    this.sourceBody.addEventListener('dragover', (event) => event.preventDefault());
    this.sourceBody.addEventListener('drop', (event) => {
      event.preventDefault();
      const file = event.dataTransfer?.files?.[0];
      if (file) void this.handleFile(file);
    });
  }

  /* ============================ 渲染 ============================ */

  private renderAll(): void {
    this.renderFlash();
    this.renderSource();
    this.renderCutPanel();
    this.renderTimelineState();
    this.renderClips();
    this.renderMutes();
    this.renderExportSummary();
    this.syncTimeline();
    this.badgeEl.textContent = this.source
      ? `${this.source.fileName} · ${(this.source.sampleRate / 1000).toFixed(1)} kHz`
      : '未载入录音';
    this.badgeEl.className = `badge${this.source ? ' ok' : ''}`;
  }

  private setFlash(kind: FlashKind, text: string): void {
    this.flash = text ? { kind, text } : null;
    this.renderFlash();
  }

  private renderFlash(): void {
    clear(this.flashEl);
    if (!this.flash) return;
    const kindClass = this.flash.kind ? ` ${this.flash.kind}` : '';
    this.flashEl.append(el('div', { class: `notice${kindClass}`, text: this.flash.text }));
  }

  private renderSource(): void {
    clear(this.sourceBody);
    if (!this.source) {
      const drop = el(
        'div',
        {
          class: 'dropzone',
          tabindex: '0',
          role: 'button',
          'aria-label': '选择或拖入 WAV 录音',
          onclick: () => this.fileInput.click(),
          onkeydown: (event: KeyboardEvent) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              this.fileInput.click();
            }
          },
        },
        el('strong', { text: '选择或拖入原声 WAV 文件' }),
        el('span', { class: 'tiny faint', text: '要求：未压缩 PCM16 · 单声道 · 44.1 kHz 或 48 kHz · 时长不超过 1 小时' }),
      );
      drop.addEventListener('dragover', (event) => {
        event.preventDefault();
        drop.classList.add('over');
      });
      drop.addEventListener('dragleave', () => drop.classList.remove('over'));
      drop.addEventListener('drop', (event) => {
        event.preventDefault();
        drop.classList.remove('over');
        const file = event.dataTransfer?.files?.[0];
        if (file) void this.handleFile(file);
      });
      this.sourceBody.append(drop);
      return;
    }

    const source = this.source;
    this.sourceBody.append(
      el(
        'div',
        { class: 'row' },
        el(
          'dl',
          { class: 'spec-list', style: 'flex:1' },
          spec('文件', source.fileName),
          spec('采样率', `${formatNumber(source.sampleRate)} Hz`),
          spec('声道 / 位深', '单声道 · PCM16'),
          spec('时长', formatDurationMs(source.durationMs)),
          spec('样点总数', formatNumber(source.samples.length)),
          spec('文件大小', formatBytes(source.fileSize)),
        ),
        el(
          'div',
          { class: 'stack', style: 'gap:6px' },
          el('button', { text: '更换录音…', onclick: () => this.fileInput.click() }),
          el('span', { class: 'tiny faint', text: '更换录音会清空当前剪稿' }),
        ),
      ),
    );
  }

  private renderTimelineState(): void {
    const hasSource = !!this.source;
    this.timelinePanel.hidden = !hasSource;
    if (!hasSource) {
      this.axisStart.textContent = '0:00.000';
      this.axisEnd.textContent = '—';
      return;
    }
    this.axisStart.textContent = `0:00.000 · 0 ms`;
    this.axisEnd.textContent = `${formatDurationMs(this.source!.durationMs)} · ${formatMsValue(this.source!.durationMs)} ms`;
    this.renderSelectionInfo();
  }

  private renderSelectionInfo(): void {
    if (!this.source) {
      this.selectionInfo.textContent = '尚未选段';
      return;
    }
    if (!this.selection) {
      this.selectionInfo.textContent = '尚未选段';
      return;
    }
    try {
      const span = validateSourceRange(this.selection.startMs, this.selection.endMs, planSourceOf(this.source));
      this.selectionInfo.textContent = `选区 ${formatMsValue(this.selection.startMs)} → ${formatMsValue(this.selection.endMs)} ms · ${formatNumber(span.endSample - span.startSample)} 样点`;
    } catch (error) {
      this.selectionInfo.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  private renderClips(): void {
    clear(this.clipsBody);
    this.clipCountBadge.textContent = `${this.doc.clips.length} 段`;
    if (!this.source) {
      this.clipsBody.append(el('p', { class: 'empty-hint', text: '先载入原声，再在时间轴上框选起止毫秒并加入选段。' }));
      return;
    }
    if (this.doc.clips.length === 0) {
      this.clipsBody.append(
        el('p', {
          class: 'empty-hint',
          text: '剪稿为空。在时间轴上拖动框选，或在下方填写起止毫秒，然后点「加入选段」。同一区间可重复加入，成片中会各取一次。',
        }),
      );
      return;
    }

    const source = this.source;
    const planSource = planSourceOf(source);
    const rangeCounts = new Map<string, number>();
    for (const clip of this.doc.clips) {
      const key = `${clip.sourceStartMs}|${clip.sourceEndMs}`;
      rangeCounts.set(key, (rangeCounts.get(key) ?? 0) + 1);
    }

    this.doc.clips.forEach((clip, index) => {
      let spanText = '区间无效';
      let spanSamples = 0;
      try {
        const span = validateSourceRange(clip.sourceStartMs, clip.sourceEndMs, planSource);
        spanSamples = span.endSample - span.startSample;
        spanText = `${formatMsValue(spanSamples / source.sampleRate * 1000)} ms · ${formatNumber(spanSamples)} 样点`;
      } catch (error) {
        spanText = error instanceof Error ? error.message : String(error);
      }

      const startInput = el('input', {
        type: 'number',
        step: '1',
        min: '0',
        value: String(clip.sourceStartMs),
        'aria-label': `第 ${index + 1} 段起点毫秒`,
      });
      const endInput = el('input', {
        type: 'number',
        step: '1',
        min: '0',
        value: String(clip.sourceEndMs),
        'aria-label': `第 ${index + 1} 段终点毫秒`,
      });
      const apply = () => {
        try {
          const startMs = parseMsInput(startInput.value, '起点');
          const endMs = parseMsInput(endInput.value, '终点');
          this.updateClip(clip.id, { sourceStartMs: startMs, sourceEndMs: endMs });
        } catch (error) {
          this.setFlash('error', error instanceof Error ? error.message : String(error));
          this.renderClips();
        }
      };
      for (const input of [startInput, endInput]) {
        input.addEventListener('change', apply);
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            apply();
          }
        });
      }

      const count = rangeCounts.get(`${clip.sourceStartMs}|${clip.sourceEndMs}`) ?? 1;
      const isPreviewing = this.preview?.clipId === clip.id;

      const card = el(
        'div',
        { class: `clip-card${isPreviewing ? ' playing' : ''}`, dataset: { clipId: clip.id } },
        el(
          'div',
          { class: 'clip-top' },
          el('span', { class: 'clip-index', text: `#${index + 1}` }),
          el('span', { class: 'tiny muted', text: '源录音区间' }),
          count > 1 ? el('span', { class: 'badge stale reuse-flag', text: `同段复用 ×${count}` }) : null,
          el('span', { class: 'spacer' }),
          el('button', {
            class: 'small',
            text: isPreviewing ? '停止' : '试听',
            title: '从本段起点试听原声，到终点自动停止',
            onclick: () => this.previewClip(clip),
          }),
          el('button', {
            class: 'small icon',
            text: '↑',
            title: '上移',
            disabled: index === 0,
            onclick: () => this.moveClip(index, -1),
          }),
          el('button', {
            class: 'small icon',
            text: '↓',
            title: '下移',
            disabled: index === this.doc.clips.length - 1,
            onclick: () => this.moveClip(index, 1),
          }),
          el('button', {
            class: 'small',
            text: '复制',
            title: '再次取用同一段',
            'data-testid': 'duplicate-clip',
            onclick: () => this.duplicateClip(clip),
          }),
          el('button', {
            class: 'small danger',
            text: '删除',
            onclick: () => this.removeClip(clip.id),
          }),
        ),
        el(
          'div',
          { class: 'clip-nums' },
          el('label', {}, '起点 ms', startInput),
          el('label', {}, '终点 ms', endInput),
        ),
        el(
          'div',
          { class: 'meta-line' },
          el('span', { text: spanText }),
          el('span', { text: '起止毫秒换算样点时向下取整' }),
          el('span', { class: 'mono', text: `source[${sampleRangeLabel(clip, source.sampleRate, source.samples.length)}]` }),
        ),
      );
      this.clipsBody.append(card);
    });
  }

  private renderMutes(): void {
    clear(this.mutesBody);
    this.muteCountBadge.textContent = `${this.doc.mutes.length} 处`;
    if (!this.source) {
      this.mutesBody.append(el('p', { class: 'empty-hint', text: '载入原声后可标注人名静音区间。' }));
      return;
    }
    if (this.doc.mutes.length === 0) {
      this.mutesBody.append(el('p', { class: 'empty-hint', text: '还没有静音区间。添加后会在原声波形上以橙色标出，导出时区间内样点写 0。' }));
      return;
    }
    const planSource = planSourceOf(this.source);
    const sorted = [...this.doc.mutes].sort((a, b) => a.startMs - b.startMs);
    for (const mute of sorted) {
      const personInput = el('input', {
        type: 'text',
        value: mute.person,
        maxlength: '40',
        'aria-label': '人名',
        placeholder: '人名',
      });
      const startInput = el('input', { type: 'number', step: '1', min: '0', value: String(mute.startMs), 'aria-label': '静音起点毫秒' });
      const endInput = el('input', { type: 'number', step: '1', min: '0', value: String(mute.endMs), 'aria-label': '静音终点毫秒' });
      let overlapText = '';
      try {
        const span = validateSourceRange(mute.startMs, mute.endMs, planSource, '静音区间');
        overlapText = `样点 ${formatNumber(span.startSample)}–${formatNumber(span.endSample)}`;
      } catch (error) {
        overlapText = error instanceof Error ? error.message : String(error);
      }

      const apply = () => {
        try {
          const person = personInput.value.trim();
          const startMs = parseMsInput(startInput.value, '静音起点');
          const endMs = parseMsInput(endInput.value, '静音终点');
          this.updateMute(mute.id, { person, startMs, endMs });
        } catch (error) {
          this.setFlash('error', error instanceof Error ? error.message : String(error));
          this.renderMutes();
        }
      };
      for (const input of [personInput, startInput, endInput]) {
        input.addEventListener('change', apply);
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            apply();
          }
        });
      }

      this.mutesBody.append(
        el(
          'div',
          { class: 'mute-card' },
          el('label', {}, '人名', personInput),
          el('label', {}, '起点 ms', startInput),
          el('label', {}, '终点 ms', endInput),
          el(
            'div',
            { class: 'stack', style: 'gap:2px;align-items:flex-end' },
            el('button', { class: 'small danger', text: '删除', onclick: () => this.removeMute(mute.id) }),
            el('span', { class: 'tiny faint mono', text: overlapText }),
          ),
        ),
      );
    }
  }

  private renderExportSummary(): void {
    this.renderExportBody();
  }

  private renderExportBody(): void {
    const state = this.exportCtl.getState();
    clear(this.exportBody);

    if (!this.source) {
      this.exportBody.append(el('p', { class: 'empty-hint', text: '载入录音并加入选段后即可生成成片。' }));
      return;
    }

    let plan: ExportPlan | null = null;
    let planError: string | null = null;
    if (this.doc.clips.length === 0) {
      planError = '剪稿为空，暂无成片计划。';
    } else {
      try {
        plan = buildExportPlan(this.doc, planSourceOf(this.source));
      } catch (error) {
        planError = error instanceof Error ? error.message : String(error);
      }
    }

    if (plan) {
      const muted = countMutedSamples(plan);
      const durationMs = planDurationMs(plan);
      this.exportBody.append(
        el(
          'dl',
          { class: 'kv', style: 'max-width:420px' },
          kv('成片时长', `${formatDurationMs(durationMs)}（${formatMsValue(durationMs)} ms）`),
          kv('成片样点', formatNumber(plan.totalSamples)),
          kv('选段数', `${plan.clipCount} 段`),
          kv('被遮盖样点', `${formatNumber(muted)}（${formatPercent(plan.totalSamples ? muted / plan.totalSamples : 0)}）`),
          kv('预计文件', formatBytes(44 + plan.totalSamples * 2)),
          kv('剪稿版本', `第 ${state.revision} 版`),
        ),
        el('p', {
          class: 'tiny faint',
          text: '遮盖样点会写 0，但成片长度不变；同一段被多次取用时，每次取用各自判定遮盖。',
        }),
      );
    } else {
      this.exportBody.append(el('div', { class: 'notice warn', text: planError ?? '暂无可生成的剪稿。' }));
    }

    const buttonRow = el(
      'div',
      { class: 'row' },
      el('button', {
        class: 'primary',
        text: state.phase === 'rendering' ? '生成中…' : state.phase === 'ready' ? '重新生成' : '生成成片 WAV',
        'data-testid': 'generate',
        disabled: !plan || state.phase === 'rendering',
        onclick: () => void this.onGenerate(),
      }),
      state.phase === 'rendering'
        ? el('button', { class: 'small', text: '取消本次生成', onclick: () => this.exportCtl.cancelActive() })
        : null,
      plan ? el('span', { class: 'tiny faint', text: `按第 ${state.revision} 版剪稿生成` }) : null,
    );
    this.exportBody.append(buttonRow);

    if (state.phase === 'rendering') {
      const fill = el('div', { class: 'progress-fill' });
      fill.style.width = formatPercent(state.progress);
      this.exportBody.append(
        el(
          'div',
          { class: 'stack', style: 'gap:6px' },
          el('div', { class: 'progress-track' }, fill),
          el('p', {
            class: 'tiny muted',
            text: `正在生成：${formatPercent(state.progress)}（${formatNumber(state.producedSamples)} / ${formatNumber(state.totalSamples)} 样点）。生成期间可继续剪辑；任何改动都会立即撤下旧下载入口并作废本次任务。`,
          }),
        ),
      );
    }

    if (state.phase === 'ready' && state.downloadUrl) {
      this.exportBody.append(
        el(
          'div',
          { class: 'download-box' },
          el(
            'div',
            { class: 'file-row' },
            el('span', { class: 'file-name mono', text: state.fileName ?? '成片.wav' }),
            el('span', { class: 'badge ok', text: '可下载' }),
          ),
          el('p', {
            class: 'tiny muted',
            text: `时长 ${state.durationMs !== null ? formatDurationMs(state.durationMs) : '—'} · ${state.clipCount ?? 0} 段 · ${formatBytes(state.sizeBytes)} · 由第 ${state.revision} 版剪稿生成`,
          }),
          el(
            'div',
            { class: 'row' },
            el('a', {
              class: 'download-button',
              'data-testid': 'download',
              href: state.downloadUrl,
              download: state.fileName ?? '成片.wav',
              text: '下载成片 WAV',
            }),
            el('span', { class: 'tiny faint', text: '剪稿一改动，此入口立即失效' }),
          ),
        ),
      );
    }

    if (state.phase === 'error') {
      this.exportBody.append(el('div', { class: 'notice error', text: `生成失败：${state.error ?? '未知错误'}` }));
    }

    if (state.phase === 'idle' && this.lastPublishedRevision !== null) {
      this.exportBody.append(
        el('div', {
          class: 'notice warn',
          text: `剪稿已改动（当前第 ${state.revision} 版），上一版成片已撤下。请重新生成；旧任务即使随后完成也不会恢复下载。`,
        }),
      );
    }

    this.exportBody.append(
      el(
        'details',
        { class: 'help' },
        el('summary', { text: '规则说明' }),
        el(
          'ul',
          {},
          el('li', { text: '起止毫秒换算为源录音样点时向下取整（floor(ms × 采样率 / 1000)）。' }),
          el('li', { text: '成片按选段列表顺序拼接；同一源区间可多次加入，每次都独立取用。' }),
          el('li', { text: '凡取自静音区间的样点，导出时写为 0；成片总时长与样点数按原选段计算，不缩短。' }),
          el('li', { text: '静音区间以源录音毫秒标注，与选段取用次数无关。' }),
          el('li', { text: '剪稿每次改动都会升级版本、撤下旧下载入口并作废正在生成的任务；旧产物晚到也不会再发布。' }),
        ),
      ),
    );
  }

  private updateExportState(state: ExportState): void {
    if (state.phase === 'ready') this.lastPublishedRevision = state.revision;
    this.renderExportBody();
  }

  /* ============================ 时间轴同步 ============================ */

  private syncTimeline(): void {
    if (!this.timeline || !this.source) return;
    this.timeline.update({
      durationMs: this.source.durationMs,
      sampleRate: this.source.sampleRate,
      peaks: this.peaks ?? computePeaksSyncEmpty(),
      clips: this.doc.clips,
      mutes: this.doc.mutes,
      cutMarker: this.activeCutMarker(),
    });
  }

  /** 核对阶段把编辑选定的删口投影到原声时间轴；切换 / 作废后返回 null。 */
  private activeCutMarker(): CutMarker | null {
    const session = this.cutSession;
    if (session?.status === 'ready' && session.result) {
      const r = session.result;
      const k = session.startChoice;
      return {
        startMs: (k / r.sampleRate) * 1000,
        endMs: ((k + r.deletedSamples) / r.sampleRate) * 1000,
        label: `删口 k=${formatNumber(k)}`,
      };
    }
    return null;
  }

  private setSelection(startMs: number, endMs: number): void {
    const start = Math.round(Math.min(startMs, endMs) * 1000) / 1000;
    const end = Math.round(Math.max(startMs, endMs) * 1000) / 1000;
    if (end - start < 1) {
      this.setFlash('warn', '选区不足 1 毫秒，请重新框选。');
      return;
    }
    this.selection = { startMs: start, endMs: end };
    this.selectionStartInput.value = formatMsValue(start);
    this.selectionEndInput.value = formatMsValue(end);
    this.renderSelectionInfo();
    this.setFlash('', '');
  }

  private normalizeSelectionInputs(): void {
    try {
      const startMs = parseMsInput(this.selectionStartInput.value, '选区起点');
      const endMs = parseMsInput(this.selectionEndInput.value, '选区终点');
      if (!this.source) throw new Error('尚未载入录音。');
      validateSourceRange(startMs, endMs, planSourceOf(this.source));
      this.selection = { startMs, endMs };
      this.renderSelectionInfo();
    } catch (error) {
      this.setFlash('error', error instanceof Error ? error.message : String(error));
    }
  }

  private seekTo(ms: number): void {
    if (!this.source) return;
    this.audio.currentTime = Math.min(this.source.durationMs, Math.max(0, ms)) / 1000;
    this.timeline?.setPlayhead(ms);
  }

  private previewClip(clip: Clip): void {
    if (!this.source) return;
    if (this.preview?.clipId === clip.id) {
      this.audio.pause();
      this.preview = null;
      this.timeline?.setHighlight(null);
      this.renderClips();
      return;
    }
    validateSourceRange(clip.sourceStartMs, clip.sourceEndMs, planSourceOf(this.source));
    this.preview = { clipId: clip.id, endMs: clip.sourceEndMs };
    this.timeline?.setHighlight(clip.id);
    this.audio.currentTime = clip.sourceStartMs / 1000;
    this.audio.play().catch(() => {
      this.preview = null;
      this.timeline?.setHighlight(null);
      this.setFlash('warn', '浏览器不允许自动播放，请点播放器上的播放键。');
    });
    this.renderClips();
  }

  private playheadRaf = 0;

  /** 播放期间的播放头刷新与「试听到段尾自动停止」。 */
  private startPlayheadLoop(): void {
    this.stopPlayheadLoop();
    const tick = () => {
      const ms = this.audio.currentTime * 1000;
      this.timeline?.setPlayhead(ms);
      if (this.preview && ms >= this.preview.endMs) {
        this.audio.pause();
        this.preview = null;
        this.timeline?.setHighlight(null);
        this.renderClips();
        return;
      }
      this.playheadRaf = requestAnimationFrame(tick);
    };
    this.playheadRaf = requestAnimationFrame(tick);
  }

  private stopPlayheadLoop(): void {
    if (this.playheadRaf) cancelAnimationFrame(this.playheadRaf);
    this.playheadRaf = 0;
  }

  /* ============================ 载入 ============================ */

  private async handleFile(file: File): Promise<void> {
    this.setFlash('', '正在读取录音…');
    this.peakGeneration += 1;
    const gen = this.peakGeneration;
    try {
      const loaded = await loadSourceFile(file);
      if (gen !== this.peakGeneration) return;
      // 换到了别的原声：先前的删节核对一律作废（含其试听 URL 与进行中的任务）。
      this.discardCutSession();
      if (this.source) URL.revokeObjectURL(this.source.audioUrl);
      this.source = loaded;
      this.peaks = null;
      this.doc = { clips: [], mutes: [] };
      this.selection = null;
      this.preview = null;
      this.lastPublishedRevision = null;
      this.lastCutSummary = null;
      this.exportCtl.notifyDocChanged();
      this.audio.src = loaded.audioUrl;
      this.selectionStartInput.value = '';
      this.selectionEndInput.value = '';
      this.mutePersonInput.value = '';
      this.muteStartInput.value = '';
      this.muteEndInput.value = '';
      this.renderAll();
      this.setFlash('ok', `已载入「${loaded.fileName}」：${formatDurationMs(loaded.durationMs)}，${formatNumber(loaded.sampleRate)} Hz，单声道 PCM16。`);
      await this.computePeaksForCurrentSource(gen, {
        readyFlash: `已载入「${loaded.fileName}」：${formatDurationMs(loaded.durationMs)}，${formatNumber(loaded.sampleRate)} Hz，单声道 PCM16。`,
      });
    } catch (error) {
      if (gen !== this.peakGeneration) return;
      this.setFlash('error', error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * 分块计算当前原声波形；世代号过期（又换了录音 / 切换了删节版）则丢弃结果。
   * silent=true 时不改动顶部提示（用于删节切换后保留切换成功摘要）。
   */
  private async computePeaksForCurrentSource(
    gen: number,
    options: { silent?: boolean; readyFlash?: string } = {},
  ): Promise<void> {
    if (!this.source) return;
    if (!options.silent) this.setFlash('', '正在计算波形…');
    const peaks = await computePeaks(this.source.samples, 3600);
    if (gen !== this.peakGeneration || !this.source) return;
    this.peaks = peaks;
    this.syncTimeline();
    if (!options.silent) {
      this.setFlash('ok', options.readyFlash ?? `波形已就绪：「${this.source.fileName}」。`);
    }
  }

  /* ============================ 删节版核对与切换 ============================ */

  private buildCutPanel(): void {
    this.cutFileInput = el('input', {
      type: 'file',
      accept: 'audio/wav,.wav,audio/x-wav',
      style: 'display:none',
      'data-testid': 'cut-file-input',
    });
    this.cutFileInput.addEventListener('change', () => {
      const file = this.cutFileInput.files?.[0];
      if (file) void this.handleCutFile(file);
      this.cutFileInput.value = '';
    });

    const head = el(
      'div',
      { class: 'panel-head' },
      el('h2', { id: 'cut-heading', text: '删节版核对与切换' }),
      el('span', {
        class: 'tiny faint',
        text: '标准 44 字节头 · 非空单声道 PCM16 · 与原声同采样率 · 分块流式核对',
      }),
    );
    this.cutBody = el('div', { class: 'stack' });
    this.cutPanel = el('section', {
      class: 'panel cut-panel',
      'data-testid': 'cut-panel',
      'aria-labelledby': 'cut-heading',
      hidden: true,
    }, head, this.cutBody);

    // 面板支持直接拖入删节版文件；监听只注册一次。
    this.cutPanel.addEventListener('dragover', (event) => event.preventDefault());
    this.cutPanel.addEventListener('drop', (event) => {
      event.preventDefault();
      const file = event.dataTransfer?.files?.[0];
      if (file) void this.handleCutFile(file);
    });
  }

  private renderCutPanel(): void {
    if (!this.cutPanel) return;
    if (!this.source) {
      this.cutPanel.hidden = true;
      clear(this.cutBody);
      this.cutProgressEl = null;
      this.cutStartInput = null;
      this.cutStartRange = null;
      this.cutChoiceReadout = null;
      return;
    }
    this.cutPanel.hidden = false;
    clear(this.cutBody);
    this.cutProgressEl = null;
    this.cutStartInput = null;
    this.cutStartRange = null;
    this.cutChoiceReadout = null;
    if (!this.cutSession) {
      this.renderCutIdle();
      return;
    }
    this.renderCutSession(this.cutSession);
  }

  private renderCutIdle(): void {
    this.cutBody.append(
      el(
        'p',
        {
          class: 'tiny muted',
          text: '档案员删掉一段误录后得到的删节版可在此换用。系统只接受与原声同采样率、标准 44 字节头的非空单声道 PCM16 WAV；核对时按固定大小分块流式读取新文件（缓冲不随时长增长），找出「从原声删去一段连续样点后与新文件逐样点相同」的全部可行删口起点（样点号从 0 起），由你选定后确认。',
        },
      ),
      el(
        'div',
        { class: 'row' },
        el('button', {
          class: 'primary',
          text: '选择删节版 WAV…',
          'data-testid': 'cut-select',
          onclick: () => this.cutFileInput.click(),
        }),
        el('span', { class: 'tiny faint', text: '也可把删节版 WAV 拖到本面板；核对期间可分别试听原声与改稿。' }),
      ),
    );
  }

  private renderCutSession(session: CutSession): void {
    this.cutBody.append(
      el(
        'div',
        { class: 'row' },
        el('span', { class: 'file-name mono', text: session.file.name }),
        el('span', { class: 'badge', text: formatBytes(session.file.size) }),
        session.status === 'checking' ? el('span', { class: 'badge working', text: '核对中' }) : null,
        session.status === 'ready' ? el('span', { class: 'badge ok', text: '核对通过' }) : null,
        session.status === 'failed' ? el('span', { class: 'badge error', text: '核对失败' }) : null,
      ),
    );

    const status = el('div', { class: 'stack', 'data-testid': 'cut-status' });
    if (session.status === 'checking') {
      const progress = el('span', { class: 'tiny muted mono', text: '正在分块逐样点核对…' });
      this.cutProgressEl = progress;
      status.append(
        el('div', {
          class: 'notice',
          text: `正在核对「${session.file.name}」：严格校验 44 字节头 / 采样率，并流式比对前缀与后缀样点。`,
        }),
        progress,
      );
    } else if (session.status === 'failed') {
      status.append(
        el('div', {
          class: 'notice error',
          'data-testid': 'cut-reason',
          text: `核对失败：${session.error ?? '未知原因'}`,
        }),
      );
    } else if (session.result) {
      const r = session.result;
      const count = r.maxStart - r.minStart + 1;
      const deletedMs = (r.deletedSamples / r.sampleRate) * 1000;
      status.append(
        el('div', {
          class: 'notice ok',
          'data-testid': 'cut-range',
          text:
            `核对通过：删节版为 ${formatNumber(r.sampleRate)} Hz 单声道 PCM16，比原声少 ${formatNumber(r.deletedSamples)} 个样点` +
            `（约 ${formatMsValue(deletedMs)} ms）。完整可行删口起点范围：${formatNumber(r.minStart)} ～ ${formatNumber(r.maxStart)}` +
            `（样点号从 0 起，含两端，共 ${formatNumber(count)} 个可行起点）。请在下方选定一个起点。`,
        }),
      );
    }
    this.cutBody.append(status);

    // 核对期间仍可试听原声与改稿（两个独立播放器，直接引用文件 blob，不解析样点）。
    this.cutBody.append(
      el(
        'div',
        { class: 'cut-audio-grid' },
        el(
          'div',
          { class: 'cut-audio-cell' },
          el('span', { class: 'tiny muted', text: '试听原声（当前页面原声）' }),
          el('audio', {
            controls: true,
            preload: 'metadata',
            src: session.sourceRef.audioUrl,
            'data-testid': 'cut-audio-original',
          }),
        ),
        el(
          'div',
          { class: 'cut-audio-cell' },
          el('span', { class: 'tiny muted', text: '试听改稿（待换用的删节版）' }),
          el('audio', {
            controls: true,
            preload: 'metadata',
            src: session.url,
            'data-testid': 'cut-audio-draft',
          }),
        ),
      ),
    );

    if (session.status === 'ready' && session.result) {
      const r = session.result;
      const startInput = el('input', {
        type: 'number',
        step: '1',
        min: String(r.minStart),
        max: String(r.maxStart),
        value: String(session.startChoice),
        'data-testid': 'cut-start-input',
        'aria-label': '删口起点样点号',
      });
      const range = el('input', {
        type: 'range',
        min: String(r.minStart),
        max: String(r.maxStart),
        step: '1',
        value: String(session.startChoice),
        'data-testid': 'cut-start-range',
        'aria-label': '删口起点滑块',
      });
      const readout = el('span', { class: 'tiny mono muted', 'data-testid': 'cut-choice-readout' });
      this.cutStartInput = startInput;
      this.cutStartRange = range;
      this.cutChoiceReadout = readout;
      startInput.addEventListener('change', () => this.setCutChoice(Number(startInput.value)));
      range.addEventListener('input', () => this.setCutChoice(Number(range.value)));

      this.cutBody.append(
        el(
          'div',
          { class: 'cut-choice' },
          el('label', { class: 'tiny muted', text: '删口起点 k（原声样点号，从 0 起；须在可行范围内）' }, startInput),
          el('div', { class: 'cut-range-wrap' }, range),
          readout,
        ),
        el(
          'div',
          { class: 'row' },
          el('button', {
            class: 'primary',
            text: '确认：按所选删口切换到删节版',
            'data-testid': 'cut-confirm',
            onclick: () => void this.confirmCutSwitch(),
          }),
          el('button', {
            class: 'small',
            text: '取消核对',
            'data-testid': 'cut-cancel',
            onclick: () => this.cancelCutSession(),
          }),
          el('span', {
            class: 'tiny faint',
            text: '确认时按当前最新剪稿换算：跨删口两侧接拢，删光的条目移除，选段顺序与重复取用照旧；原声与剪稿一起切换，旧下载同时撤下。',
          }),
        ),
      );
      this.updateCutChoiceReadout();
    } else if (session.status === 'checking') {
      this.cutBody.append(
        el(
          'div',
          { class: 'row' },
          el('button', {
            class: 'small',
            text: '取消核对',
            'data-testid': 'cut-cancel',
            onclick: () => this.cancelCutSession(),
          }),
        ),
      );
    } else {
      this.cutBody.append(
        el(
          'div',
          { class: 'row' },
          el('button', {
            class: 'primary',
            text: '重新选择删节版 WAV…',
            'data-testid': 'cut-reselect',
            onclick: () => this.cutFileInput.click(),
          }),
          el('button', {
            class: 'small',
            text: '关闭',
            'data-testid': 'cut-cancel',
            onclick: () => this.cancelCutSession(),
          }),
        ),
      );
    }
  }

  private updateCutChoiceReadout(): void {
    const session = this.cutSession;
    if (!session?.result || !this.cutChoiceReadout) return;
    const r = session.result;
    const k = session.startChoice;
    const cutEnd = k + r.deletedSamples;
    const startMs = (k / r.sampleRate) * 1000;
    const endMs = (cutEnd / r.sampleRate) * 1000;
    this.cutChoiceReadout.textContent =
      `将删除原声样点 [${formatNumber(k)} … ${formatNumber(cutEnd)})（共 ${formatNumber(r.deletedSamples)} 样点）` +
      ` ≈ ${formatMsValue(startMs)} → ${formatMsValue(endMs)} ms；接拢后新稿 ${formatNumber(r.draftLength)} 样点`;
    this.timeline?.update({ cutMarker: this.activeCutMarker() });
  }

  private setCutChoice(raw: number): void {
    const session = this.cutSession;
    if (!session?.result) return;
    const r = session.result;
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < r.minStart || raw > r.maxStart) {
      this.setFlash('error', `删口起点必须是 ${formatNumber(r.minStart)}～${formatNumber(r.maxStart)} 之间的整数样点。`);
      if (this.cutStartInput) this.cutStartInput.value = String(session.startChoice);
      if (this.cutStartRange) this.cutStartRange.value = String(session.startChoice);
      return;
    }
    session.startChoice = raw;
    if (this.cutStartInput) this.cutStartInput.value = String(raw);
    if (this.cutStartRange) this.cutStartRange.value = String(raw);
    this.updateCutChoiceReadout();
  }

  /** 作废当前核对会话：中止流式任务并撤销改稿试听 URL（已转移的除外）。 */
  private discardCutSession(): void {
    const session = this.cutSession;
    if (session) {
      session.abort.abort();
      if (!session.urlTransferred) URL.revokeObjectURL(session.url);
    }
    this.cutSession = null;
    this.cutProgressEl = null;
    this.cutStartInput = null;
    this.cutStartRange = null;
    this.cutChoiceReadout = null;
    this.timeline?.update({ cutMarker: null });
  }

  private cancelCutSession(): void {
    this.discardCutSession();
    this.renderCutPanel();
    this.setFlash('', '已取消删节版核对，当前原声、剪稿与下载均未改动。');
  }

  private async cutYield(): Promise<void> {
    const delay = App.cutVerifyDelayMs ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    else await new Promise((resolve) => setTimeout(resolve, 0));
  }

  private async handleCutFile(file: File): Promise<void> {
    if (!this.source) {
      this.setFlash('error', '请先载入原声，再选择删节版进行核对。');
      return;
    }
    // 选择新的删节版：上一次核对（无论核对中还是已有结果）立即作废。
    this.discardCutSession();

    const session: CutSession = {
      id: ++this.cutSessionSeq,
      file,
      url: URL.createObjectURL(file),
      sourceRef: this.source,
      status: 'checking',
      result: null,
      error: null,
      startChoice: 0,
      abort: new AbortController(),
      urlTransferred: false,
    };
    this.cutSession = session;
    this.renderCutPanel();

    try {
      const result = await verifyCutFile(fileCutReader(file), {
        originalSamples: this.source.samples,
        sampleRate: this.source.sampleRate,
        signal: session.abort.signal,
        yieldToHost: () => this.cutYield(),
        onProgress: (phase, done, total) => {
          if (this.cutSession !== session || !this.cutProgressEl) return;
          const direction = phase === 'prefix' ? '正向' : '反向';
          this.cutProgressEl.textContent = `正在${direction}比对样点：${formatNumber(done)} / ${formatNumber(total)} …`;
        },
      });
      // 结果返回时会话已被替换 / 原声已更换 / 已取消：一律丢弃。
      if (this.cutSession !== session || session.abort.signal.aborted) return;
      session.result = result;
      session.status = 'ready';
      session.startChoice = result.minStart;
      this.renderCutPanel();
      this.setFlash(
        'ok',
        `删节版核对通过：可行删口起点 ${formatNumber(result.minStart)}～${formatNumber(result.maxStart)}（样点），请在面板中选定后确认切换。`,
      );
    } catch (error) {
      if (this.cutSession !== session) return;
      if (error instanceof CutVerifyAborted || session.abort.signal.aborted) return;
      session.status = 'failed';
      session.error = error instanceof Error ? error.message : String(error);
      this.renderCutPanel();
      this.setFlash('error', `删节版核对失败：${session.error}`);
      // 核对失败不触碰原声、剪稿与已有下载。
    }
  }

  /**
   * 确认切换：先完整解析改稿并按「最新剪稿」完成换算，
   * 全部成功后才替换原声 / 剪稿 / 下载入口；任何失败都保留现状。
   */
  private async confirmCutSwitch(): Promise<void> {
    if (this.cutConfirmInProgress) return;
    const session = this.cutSession;
    if (!session || session.status !== 'ready' || !session.result) {
      this.setFlash('error', '请先完成删节版核对，并选择一个可行的删口起点。');
      return;
    }
    if (this.source !== session.sourceRef) {
      this.discardCutSession();
      this.renderCutPanel();
      this.setFlash('error', '原声已经更换为别的录音，先前的删节核对已作废，请重新选择删节版。');
      return;
    }
    const range = session.result;
    const k = session.startChoice;
    if (!Number.isInteger(k) || k < range.minStart || k > range.maxStart) {
      this.setFlash('error', `所选删口起点 ${formatNumber(k)} 不在可行范围 ${formatNumber(range.minStart)}～${formatNumber(range.maxStart)} 内。`);
      this.renderCutPanel();
      return;
    }

    const oldSource = this.source;
    const oldAudioUrl = oldSource.audioUrl;
    this.cutConfirmInProgress = true;
    this.setFlash('', '正在按所选删口切换到删节版…');
    try {
      // 切换时才把改稿完整读入内存成为新原声（核对阶段是分块流式读取的）。
      const buffer = await session.file.arrayBuffer();
      // 读取期间若换了别的原声 / 取消 / 改选，会话已作废：放弃本次提交。
      if (this.cutSession !== session || this.source !== session.sourceRef) return;
      const parsed = parseWav(buffer);
      if (parsed.sampleRate !== range.sampleRate || parsed.samples.length !== range.draftLength) {
        throw new Error('删节版文件内容与核对结果不一致，请重新选择并核对。');
      }

      // 按确认时刻的最新剪稿换算（this.doc 始终是当前稿）。
      const transformed = transformDocAcrossCut(
        this.doc,
        planSourceOf(oldSource),
        { startSample: k, deletedSamples: range.deletedSamples },
      );

      const newSource: LoadedSource = {
        fileName: session.file.name,
        fileSize: session.file.size,
        sampleRate: parsed.sampleRate,
        samples: parsed.samples,
        durationMs: parsed.durationMs,
        audioUrl: session.url, // 试听 URL 直接转作新原声播放器地址
      };

      // —— 以下为提交点：此前任何一步失败都不会走到这里 ——
      session.urlTransferred = true;
      this.cutSession = null;
      this.cutProgressEl = null;
      this.cutStartInput = null;
      this.cutStartRange = null;
      this.cutChoiceReadout = null;
      this.lastCutSummary = {
        fileName: session.file.name,
        startSample: k,
        deletedSamples: range.deletedSamples,
        minStart: range.minStart,
        maxStart: range.maxStart,
        stats: transformed.stats,
      };

      this.audio.pause();
      this.source = newSource;
      this.audio.src = session.url;
      URL.revokeObjectURL(oldAudioUrl);

      this.peaks = null;
      this.selection = null;
      this.preview = null;
      this.selectionStartInput.value = '';
      this.selectionEndInput.value = '';
      this.mutePersonInput.value = '';
      this.muteStartInput.value = '';
      this.muteEndInput.value = '';
      this.doc = transformed.doc;

      // 原声与剪稿一起切换：撤下旧下载入口、作废旧生成任务、版本 +1。
      this.exportCtl.notifyDocChanged();

      this.peakGeneration += 1;
      const gen = this.peakGeneration;
      this.renderAll();

      const s = transformed.stats;
      const detail: string[] = [`选段 ${s.clipsBefore} → ${s.clipsAfter} 段`];
      if (s.clipsRemoved > 0) detail.push(`移除整条删光选段 ${s.clipsRemoved} 段`);
      if (s.clipsJoined > 0) detail.push(`跨删口接拢 ${s.clipsJoined} 段`);
      if (s.mutesBefore > 0 || s.mutesRemoved > 0 || s.mutesJoined > 0) {
        detail.push(`静音 ${s.mutesBefore} → ${s.mutesAfter} 处`);
        if (s.mutesRemoved > 0) detail.push(`移除删光静音 ${s.mutesRemoved} 处`);
        if (s.mutesJoined > 0) detail.push(`跨删口接拢 ${s.mutesJoined} 处`);
      }
      this.setFlash(
        'ok',
        `已切换到删节版「${session.file.name}」：删口起点 k=${formatNumber(k)}，删除 ${formatNumber(range.deletedSamples)} 样点` +
          `（可行范围 ${formatNumber(range.minStart)}～${formatNumber(range.maxStart)}）。${detail.join('；')}。旧下载入口已撤下，请按新剪稿重新生成。`,
      );
      await this.computePeaksForCurrentSource(gen, { silent: true });
    } catch (error) {
      // 切换失败：保留当时的原声、剪稿、下载与核对面板（含已选起点）。
      this.setFlash(
        'error',
        `切换失败：${error instanceof Error ? error.message : String(error)}。当前原声、剪稿和已生成下载均保留，可修正后重试。`,
      );
      this.renderCutPanel();
    } finally {
      this.cutConfirmInProgress = false;
    }
  }

  /* ============================ 剪稿操作 ============================ */

  private commitDoc(next: EditDoc): void {
    this.doc = next;
    this.exportCtl.notifyDocChanged();
    this.renderClips();
    this.renderMutes();
    this.renderExportBody();
    this.syncTimeline();
  }

  private addClipFromSelection(): void {
    if (!this.source) return;
    try {
      const startMs = parseMsInput(this.selectionStartInput.value, '选区起点');
      const endMs = parseMsInput(this.selectionEndInput.value, '选区终点');
      const span = validateSourceRange(startMs, endMs, planSourceOf(this.source));
      const clip: Clip = {
        id: newId(),
        sourceStartMs: startMs,
        sourceEndMs: endMs,
      };
      this.selection = { startMs, endMs };
      this.commitDoc({ ...this.doc, clips: [...this.doc.clips, clip] });
      this.setFlash('ok', `已加入第 ${this.doc.clips.length} 段：${formatMsValue(startMs)} → ${formatMsValue(endMs)} ms（${formatNumber(span.endSample - span.startSample)} 样点）。`);
    } catch (error) {
      this.setFlash('error', error instanceof Error ? error.message : String(error));
    }
  }

  private updateClip(id: string, patch: Partial<Pick<Clip, 'sourceStartMs' | 'sourceEndMs'>>): void {
    if (!this.source) return;
    const clip = this.doc.clips.find((c) => c.id === id);
    if (!clip) return;
    const next = { ...clip, ...patch };
    validateSourceRange(next.sourceStartMs, next.sourceEndMs, planSourceOf(this.source));
    this.commitDoc({
      ...this.doc,
      clips: this.doc.clips.map((c) => (c.id === id ? next : c)),
    });
    this.setFlash('ok', '选段已更新，旧下载入口已撤下。');
  }

  private removeClip(id: string): void {
    this.commitDoc({ ...this.doc, clips: this.doc.clips.filter((c) => c.id !== id) });
    this.setFlash('ok', '选段已删除。');
  }

  private moveClip(index: number, delta: number): void {
    const target = index + delta;
    if (target < 0 || target >= this.doc.clips.length) return;
    const clips = [...this.doc.clips];
    const [moved] = clips.splice(index, 1);
    clips.splice(target, 0, moved);
    this.commitDoc({ ...this.doc, clips });
    this.setFlash('ok', `第 ${index + 1} 段已移到第 ${target + 1} 位。`);
  }

  private duplicateClip(clip: Clip): void {
    if (!this.source) return;
    validateSourceRange(clip.sourceStartMs, clip.sourceEndMs, planSourceOf(this.source));
    const copy: Clip = { ...clip, id: newId() };
    this.commitDoc({ ...this.doc, clips: [...this.doc.clips, copy] });
    this.setFlash('ok', '已再次取用同一段；成片中两次取用各自独立。');
  }

  private addMute(): void {
    if (!this.source) return;
    try {
      const person = this.mutePersonInput.value.trim() || '未署名';
      const startMs = parseMsInput(this.muteStartInput.value, '静音起点');
      const endMs = parseMsInput(this.muteEndInput.value, '静音终点');
      validateSourceRange(startMs, endMs, planSourceOf(this.source), '静音区间');
      const mute: MuteRange = { id: newId(), person, startMs, endMs };
      this.commitDoc({ ...this.doc, mutes: [...this.doc.mutes, mute] });
      this.mutePersonInput.value = '';
      this.muteStartInput.value = '';
      this.muteEndInput.value = '';
      this.setFlash('ok', `已添加「${person}」的静音区间：${formatMsValue(startMs)} → ${formatMsValue(endMs)} ms。`);
    } catch (error) {
      this.setFlash('error', error instanceof Error ? error.message : String(error));
    }
  }

  private updateMute(id: string, patch: Partial<Omit<MuteRange, 'id'>>): void {
    if (!this.source) return;
    const mute = this.doc.mutes.find((m) => m.id === id);
    if (!mute) return;
    const next = { ...mute, ...patch };
    validateSourceRange(next.startMs, next.endMs, planSourceOf(this.source), '静音区间');
    this.commitDoc({
      ...this.doc,
      mutes: this.doc.mutes.map((m) => (m.id === id ? next : m)),
    });
    this.setFlash('ok', '静音区间已更新，旧下载入口已撤下。');
  }

  private removeMute(id: string): void {
    this.commitDoc({ ...this.doc, mutes: this.doc.mutes.filter((m) => m.id !== id) });
    this.setFlash('ok', '静音区间已删除。');
  }

  private prefillMuteFromSelection(): void {
    if (!this.source) return;
    try {
      const startMs = parseMsInput(this.selectionStartInput.value, '选区起点');
      const endMs = parseMsInput(this.selectionEndInput.value, '选区终点');
      validateSourceRange(startMs, endMs, planSourceOf(this.source), '静音区间');
      this.muteStartInput.value = formatMsValue(startMs);
      this.muteEndInput.value = formatMsValue(endMs);
      this.mutePersonInput.focus();
      this.muteStartInput.scrollIntoView({ block: 'center', behavior: 'smooth' });
      this.setFlash('', '已在静音区间表单中填入当前选区，补充人名后点「添加静音区间」。');
    } catch (error) {
      this.setFlash('error', error instanceof Error ? error.message : String(error));
    }
  }

  /* ============================ 生成 ============================ */

  private async onGenerate(): Promise<void> {
    if (!this.source) return;
    let plan: ExportPlan;
    try {
      plan = buildExportPlan(this.doc, planSourceOf(this.source));
    } catch (error) {
      this.setFlash('error', error instanceof Error ? error.message : String(error));
      if (error instanceof EditError) this.renderExportBody();
      return;
    }
    const sourceSamples = this.source.samples;
    const sourceRate = this.source.sampleRate;
    this.setFlash('', '正在生成成片…');

    const ok = await this.exportCtl.generate(async ({ signal, onProgress }) => {
      const bytes = await renderPlanToWavAsync(
        plan,
        sourceSamples,
        {
          onProgress,
          isCancelled: () => signal.aborted,
          chunkSamples: Math.max(120_000, Math.floor(sourceRate / 4)),
        },
      );
      if (!bytes) return null;
      if (App.renderDelayMs) await new Promise((r) => setTimeout(r, App.renderDelayMs ?? 0));
      return {
        bytes,
        durationMs: (plan.totalSamples / sourceRate) * 1000,
        clipCount: plan.clipCount,
      };
    }, plan.totalSamples);

    const state = this.exportCtl.getState();
    if (ok) {
      this.setFlash('ok', '成片已生成，下载入口见下方；剪稿一改动入口即失效。');
    } else if (state.phase === 'idle') {
      this.setFlash('warn', '本次生成已被取消或剪稿已改动，未发布成片。');
    } else if (state.phase === 'error') {
      this.setFlash('error', `生成失败：${state.error}`);
    }
  }

  /** 供调试与自动化检查读取当前剪稿（只读快照）。 */
  getSnapshot(): {
    doc: EditDoc;
    source: LoadedSource | null;
    exportState: ExportState;
    cut: {
      id: number;
      status: CutSession['status'];
      fileName: string;
      startChoice: number;
      result: CutVerification | null;
      error: string | null;
    } | null;
    lastCut: LastCutSummary | null;
  } {
    return {
      doc: structuredClone(this.doc),
      source: this.source,
      exportState: this.exportCtl.getState(),
      cut: this.cutSession
        ? {
            id: this.cutSession.id,
            status: this.cutSession.status,
            fileName: this.cutSession.file.name,
            startChoice: this.cutSession.startChoice,
            result: this.cutSession.result ? { ...this.cutSession.result } : null,
            error: this.cutSession.error,
          }
        : null,
      lastCut: this.lastCutSummary ? { ...this.lastCutSummary, stats: { ...this.lastCutSummary.stats } } : null,
    };
  }
}

/* ============================ 小工具 ============================ */

function spec(label: string, value: string): HTMLElement {
  return el('div', {}, el('span', { class: 'k', text: label }), el('span', { class: 'v', text: value }));
}

function kv(label: string, value: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  fragment.append(el('dt', { text: label }), el('dd', { text: value }));
  return fragment;
}

function sampleRangeLabel(clip: Clip, sampleRate: number, length: number): string {
  const start = Math.floor((clip.sourceStartMs * sampleRate) / 1000);
  const end = Math.min(length, Math.floor((clip.sourceEndMs * sampleRate) / 1000));
  return `${formatNumber(start)}…${formatNumber(end)}`;
}

function computePeaksSyncEmpty(): Peaks {
  return { buckets: 1, min: new Float32Array(1), max: new Float32Array(1) };
}
