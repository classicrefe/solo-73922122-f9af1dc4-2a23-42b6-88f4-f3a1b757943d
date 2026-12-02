/**
 * 删节版（误录删段）核对与剪稿跨删口换算的纯逻辑。
 *
 * 核心事实：设原声 O 有 N 个样点，删节版 C 有 M 个样点，
 * 从原声删去一段连续样点 [k, k+d)（d = N - M > 0）后与 C 逐样点相同，
 * 当且仅当：
 *   - 前缀对齐：O[0, k) == C[0, k)            → k <= LCP(O, C)
 *   - 后缀对齐：O[k+d, N) == C[k, M)，即 C[j] == O[j+d]（j >= k）
 *     → M - k <= LCS(O, C)                      → k >= M - LCS
 * 因此全部可行删口起点恒为一个整数区间：
 *   [max(0, M - LCS), min(M, LCP)]（含两端，样点号从 0 起）。
 * 连续静音 / 重复内容会让这个区间包含多个起点，由编辑选定其中一个。
 */

import type { EditDoc, PlanSource, SampleSpan } from './model';
import { muteToSpan, validateSourceRange } from './model';

/** 编辑选定的删口：在原声样点坐标中删除 [startSample, startSample + deletedSamples)。 */
export interface CutSelection {
  /** 删口起点 k（原声样点号，从 0 起） */
  startSample: number;
  /** 被删连续样点数 d（= 原声长度 - 删节版长度） */
  deletedSamples: number;
}

/** 完整可行删口范围（含两端）。 */
export interface CutRange {
  originalLength: number;
  draftLength: number;
  deletedSamples: number;
  /** 可行起点下界 kMin（含） */
  minStart: number;
  /** 可行起点上界 kMax（含） */
  maxStart: number;
}

/** 删口核对结果 = 可行范围 + 采样率等元信息。 */
export interface CutVerification extends CutRange {
  sampleRate: number;
}

/**
 * 由前缀公共长度 lcp 与后缀公共长度 lcs 求完整可行起点区间。
 * 长度差非正（删节版不比原声短）或区间为空时返回 null（即不存在可行删口）。
 */
export function cutRangeFromCommon(
  lcp: number,
  lcs: number,
  originalLength: number,
  draftLength: number,
): CutRange | null {
  const deletedSamples = originalLength - draftLength;
  if (deletedSamples <= 0) return null;
  const minStart = Math.max(0, draftLength - lcs);
  const maxStart = Math.min(draftLength, lcp);
  if (!Number.isInteger(minStart) || !Number.isInteger(maxStart) || minStart > maxStart) {
    return null;
  }
  return { originalLength, draftLength, deletedSamples, minStart, maxStart };
}

/** 所选起点是否落在完整可行范围内。 */
export function isFeasibleStart(range: CutRange, startSample: number): boolean {
  return (
    Number.isInteger(startSample) &&
    startSample >= range.minStart &&
    startSample <= range.maxStart
  );
}

/**
 * 把原声坐标上的一个样点区间 [a, b) 映射到删节版坐标。
 *
 * 规则（题目要求）：
 *  - 只保留没被删掉的样点；
 *  - 跨删口的两侧在新稿中接拢为一个连续区间（不拆成两条）；
 *  - 整条落在删段内的区间返回 null（条目移除）；
 *  - 区间只覆盖删段一侧时，保留幸存部分并把右段坐标整体前移 d。
 *
 * 返回映射后的新坐标区间，以及是否为「跨删口两侧接拢」。
 */
export function mapSpanAcrossCut(
  span: SampleSpan,
  cut: CutSelection,
): { span: SampleSpan; joinedAcrossCut: boolean } | null {
  const k = cut.startSample;
  const cutEnd = k + cut.deletedSamples;
  const a = span.startSample;
  const b = span.endSample;

  // 左幸存段：原声 [a, min(b, k))，在删节版中坐标不变。
  const leftEnd = Math.min(b, k);
  const hasLeft = a < leftEnd;
  // 右幸存段：原声 [max(a, cutEnd), b)，在删节版中坐标减 d。
  const rightStart = Math.max(a, cutEnd);
  const hasRight = rightStart < b;

  if (!hasLeft && !hasRight) return null;

  if (hasLeft && hasRight) {
    // 两侧都有幸存样点：跨删口接拢，新区间为 [a, b - d)。
    return { span: { startSample: a, endSample: b - cut.deletedSamples }, joinedAcrossCut: true };
  }
  if (hasLeft) {
    return { span: { startSample: a, endSample: leftEnd }, joinedAcrossCut: false };
  }
  return {
    span: { startSample: rightStart - cut.deletedSamples, endSample: b - cut.deletedSamples },
    joinedAcrossCut: false,
  };
}

/**
 * 样点边界 → 文档毫秒值的编码。
 *
 * 页面的权威换算仍是 floor(ms * sr / 1000)。直接写样点桶左缘
 * (s / sr) * 1000 在浮点往返时可能被 floor 回 s-1（实测大量样点如此），
 * 所以一般边界写样点桶中点 (s + 0.5) * 1000 / sr，floor 后稳定回到 s。
 * 终点恰好等于新录音长度时，写与 durationMs 同式的值，
 * 由 validateSourceRange 的贴边规则夹到最后一个样点。
 */
export function encodeBoundaryMs(sample: number, sampleRate: number, atDurationEnd = false): number {
  if (atDurationEnd) return (sample / sampleRate) * 1000;
  return ((sample + 0.5) / sampleRate) * 1000;
}

export interface CutTransformStats {
  clipsBefore: number;
  clipsAfter: number;
  clipsRemoved: number;
  /** 跨删口、两侧接拢的选段数 */
  clipsJoined: number;
  mutesBefore: number;
  mutesAfter: number;
  mutesRemoved: number;
  mutesJoined: number;
}

export interface CutTransformResult {
  doc: EditDoc;
  stats: CutTransformStats;
}

/**
 * 确认切换时，按「最新剪稿」把选段与静音区间换算到删节版坐标。
 * 选段/静音的顺序、重复取用与署名一律照旧；只有整条被删光的条目移除。
 * 不读取音频样点，只做边界换算（与 buildExportPlan 同一套毫秒→样点规则）。
 */
export function transformDocAcrossCut(
  doc: EditDoc,
  oldSource: PlanSource,
  cut: CutSelection,
): CutTransformResult {
  const sampleRate = oldSource.sampleRate;
  const newLength = oldSource.lengthSamples - cut.deletedSamples;
  if (newLength <= 0) throw new Error('删节版样点数为 0，无法切换。');
  if (cut.startSample < 0 || cut.startSample + cut.deletedSamples > oldSource.lengthSamples) {
    throw new Error('所选删口超出原声样点范围。');
  }

  const nextClips: EditDoc['clips'] = [];
  let clipsRemoved = 0;
  let clipsJoined = 0;
  for (const clip of doc.clips) {
    const oldSpan = validateSourceRange(clip.sourceStartMs, clip.sourceEndMs, oldSource, '选段');
    const mapped = mapSpanAcrossCut(oldSpan, cut);
    if (!mapped) {
      clipsRemoved += 1;
      continue;
    }
    if (mapped.joinedAcrossCut) clipsJoined += 1;
    const { startSample, endSample } = mapped.span;
    nextClips.push({
      ...clip,
      sourceStartMs: encodeBoundaryMs(startSample, sampleRate),
      sourceEndMs: encodeBoundaryMs(endSample, sampleRate, endSample === newLength),
    });
  }

  const nextMutes: EditDoc['mutes'] = [];
  let mutesRemoved = 0;
  let mutesJoined = 0;
  for (const mute of doc.mutes) {
    const oldSpan = muteToSpan(mute, oldSource);
    if (!oldSpan) {
      // 原本就短于 1 个样点、不产生遮盖的静音标记：保持原样（仍然无效）。
      nextMutes.push({ ...mute });
      continue;
    }
    const mapped = mapSpanAcrossCut(oldSpan, cut);
    if (!mapped) {
      mutesRemoved += 1;
      continue;
    }
    if (mapped.joinedAcrossCut) mutesJoined += 1;
    const { startSample, endSample } = mapped.span;
    nextMutes.push({
      ...mute,
      startMs: encodeBoundaryMs(startSample, sampleRate),
      endMs: encodeBoundaryMs(endSample, sampleRate, endSample === newLength),
    });
  }

  return {
    doc: { clips: nextClips, mutes: nextMutes },
    stats: {
      clipsBefore: doc.clips.length,
      clipsAfter: nextClips.length,
      clipsRemoved,
      clipsJoined,
      mutesBefore: doc.mutes.length,
      mutesAfter: nextMutes.length,
      mutesRemoved,
      mutesJoined,
    },
  };
}
