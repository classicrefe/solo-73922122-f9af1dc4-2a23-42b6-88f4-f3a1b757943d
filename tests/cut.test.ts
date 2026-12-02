import { describe, expect, it } from 'vitest';
import {
  cutRangeFromCommon,
  encodeBoundaryMs,
  mapSpanAcrossCut,
  transformDocAcrossCut,
  type CutSelection,
} from '../src/cut';
import { buildExportPlan, type EditDoc, type SampleSpan } from '../src/model';
import { renderPlan } from '../src/render';
import {
  buildSilenceAmbiguityOriginal,
  deleteSegment,
  exhaustiveFeasibleStarts,
  CUT_SR,
} from './cut-helpers';

function commonPrefixSuffix(o: Int16Array, c: Int16Array): { lcp: number; lcs: number } {
  let lcp = 0;
  while (lcp < c.length && o[lcp] === c[lcp]) lcp++;
  let lcs = 0;
  while (lcs < c.length && o[o.length - 1 - lcs] === c[c.length - 1 - lcs]) lcs++;
  return { lcp, lcs };
}

describe('cutRangeFromCommon —— 完整可行删口范围', () => {
  it('连续静音造成一整段连续的多个可行起点（题目场景）', () => {
    const orig = buildSilenceAmbiguityOriginal(); // 各 500ms：p=L=q=22050，N=66150
    const d = 2000;
    const trueK = orig.prefix + 500; // 22550，真实删口藏在静音里
    const cut = deleteSegment(orig.samples, trueK, d); // M=64150
    const { lcp, lcs } = commonPrefixSuffix(orig.samples, cut);
    const range = cutRangeFromCommon(lcp, lcs, orig.length, cut.length)!;
    expect(range).toEqual({
      originalLength: 66150,
      draftLength: 64150,
      deletedSamples: 2000,
      minStart: 22050,
      maxStart: 42100,
    });
    expect(range.maxStart - range.minStart + 1).toBe(20051);
    // 区间内每个起点都真的可行，区间外都不可行（暴力核对）。
    const feasible = exhaustiveFeasibleStarts(orig.samples, cut);
    expect(feasible.map((k) => k - range.minStart)).toEqual(
      Array.from({ length: 20051 }, (_, i) => i),
    );
    expect(feasible[0]).toBe(range.minStart);
    expect(feasible[feasible.length - 1]).toBe(range.maxStart);
  });

  it('重复内容（周期样点）可行集仍是连续区间且与暴力枚举一致（随机性质）', () => {
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let caseIndex = 0; caseIndex < 200; caseIndex++) {
      const n = 1 + Math.floor(rand() * 14);
      const o = new Int16Array(n);
      for (let i = 0; i < n; i++) o[i] = rand();
      const d = 1 + Math.floor(rand() * Math.max(1, n - 1));
      const k0 = Math.floor(rand() * (n - d + 1));
      const c = deleteSegment(o, k0, d);
      const { lcp, lcs } = commonPrefixSuffix(o, c);
      const range = cutRangeFromCommon(lcp, lcs, n, c.length);
      const feasible = exhaustiveFeasibleStarts(o, c);
      if (feasible.length === 0) {
        expect(range).toBeNull();
      } else {
        expect(range).not.toBeNull();
        expect(range!.minStart).toBe(feasible[0]);
        expect(range!.maxStart).toBe(feasible[feasible.length - 1]);
        expect(feasible).toHaveLength(range!.maxStart - range!.minStart + 1);
        for (const k of feasible) {
          expect(k).toBeGreaterThanOrEqual(range!.minStart);
          expect(k).toBeLessThanOrEqual(range!.maxStart);
        }
      }
    }
  });

  it('无关改稿不存在可行删口', () => {
    const o = new Int16Array([1, 2, 3, 4, 5, 6]);
    const c = new Int16Array([9, 8, 7]); // d=3，但内容完全对不上
    const { lcp, lcs } = commonPrefixSuffix(o, c);
    expect(cutRangeFromCommon(lcp, lcs, o.length, c.length)).toBeNull();
    expect(exhaustiveFeasibleStarts(o, c)).toEqual([]);
  });

  it('删节版不比原声短时返回 null', () => {
    expect(cutRangeFromCommon(1, 1, 10, 10)).toBeNull();
    expect(cutRangeFromCommon(1, 1, 10, 12)).toBeNull();
  });
});

describe('mapSpanAcrossCut —— 区间映射与接拢', () => {
  const cut: CutSelection = { startSample: 30000, deletedSamples: 2000 }; // 删 [30000,32000)

  const map = (a: number, b: number) => mapSpanAcrossCut({ startSample: a, endSample: b }, cut);

  it('完全在删口之前：坐标不变', () => {
    expect(map(0, 13230)).toEqual({ span: { startSample: 0, endSample: 13230 }, joinedAcrossCut: false });
  });

  it('越过删口起点但终点落在删段内：只保留左幸存段', () => {
    expect(map(17640, 30870)).toEqual({
      span: { startSample: 17640, endSample: 30000 },
      joinedAcrossCut: false,
    });
    expect(map(29988, 31752)).toEqual({
      span: { startSample: 29988, endSample: 30000 },
      joinedAcrossCut: false,
    });
  });

  it('起点落在删段内、终点在删口后：删去落在删段中的头部，保留右段并前移 d', () => {
    expect(map(33075, 35280)).toEqual({
      span: { startSample: 31075, endSample: 33280 },
      joinedAcrossCut: false,
    });
    // 起点 31000 在删段 [30000,32000) 内：[31000,32000) 随删段去掉，右段从 cutEnd 起映射。
    expect(map(31000, 40000)).toEqual({
      span: { startSample: 30000, endSample: 38000 },
      joinedAcrossCut: false,
    });
  });

  it('起点恰好等于删口终点：右段前移 d', () => {
    expect(map(32000, 40000)).toEqual({
      span: { startSample: 30000, endSample: 38000 },
      joinedAcrossCut: false,
    });
  });

  it('整条落在删段内（含与删段完全重合）：移除', () => {
    expect(map(30429, 31311)).toBeNull();
    expect(map(30000, 32000)).toBeNull();
    expect(map(30001, 31999)).toBeNull();
  });

  it('跨删口且两侧都有样点：接拢为 [a, b-d)', () => {
    expect(map(26460, 44100)).toEqual({
      span: { startSample: 26460, endSample: 42100 },
      joinedAcrossCut: true,
    });
  });

  it('删口在开头 k=0 与结尾 k=M 的边界情形', () => {
    const head: CutSelection = { startSample: 0, deletedSamples: 1000 };
    expect(mapSpanAcrossCut({ startSample: 0, endSample: 44100 }, head)).toEqual({
      span: { startSample: 0, endSample: 43100 },
      joinedAcrossCut: false, // 只有右幸存段
    });
    const tail: CutSelection = { startSample: 43100, deletedSamples: 1000 };
    expect(mapSpanAcrossCut({ startSample: 0, endSample: 44100 }, tail)).toEqual({
      span: { startSample: 0, endSample: 43100 },
      joinedAcrossCut: false, // 只有左幸存段
    });
  });
});

describe('transformDocAcrossCut —— 按最新剪稿换算', () => {
  const sr = CUT_SR;
  const orig = buildSilenceAmbiguityOriginal(); // N=66150
  const d = 2000;
  const k = 30000; // 编辑选定的可行起点（范围 22050..42100）
  const cutSamples = deleteSegment(orig.samples, 22550, d); // 实际改稿（与 k 选择无关，逐样点一致）
  const newSource = { sampleRate: sr, lengthSamples: orig.length - d, durationMs: ((orig.length - d) / sr) * 1000 };

  // 7 段选段（含一条将被删光、一条跨删口接拢、一条复用）+ 2 处静音（一处删光）。
  const doc: EditDoc = {
    clips: [
      { id: 'c1', sourceStartMs: 0, sourceEndMs: 300 },
      { id: 'c2', sourceStartMs: 400, sourceEndMs: 700 },
      { id: 'c3', sourceStartMs: 750, sourceEndMs: 800 },
      { id: 'c4', sourceStartMs: 680, sourceEndMs: 720 },
      { id: 'c5-deleted', sourceStartMs: 690, sourceEndMs: 710 },
      { id: 'c6-cross', sourceStartMs: 600, sourceEndMs: 1000 },
      { id: 'c7-dup', sourceStartMs: 0, sourceEndMs: 300 },
    ],
    mutes: [
      { id: 'm1-cross', person: '李四', startMs: 650, endMs: 750 },
      { id: 'm2-deleted', person: '王五', startMs: 695, endMs: 705 },
    ],
  };

  it('顺序 / 复用 / 署名照旧，删光条目移除，跨口接拢', () => {
    const result = transformDocAcrossCut(doc, {
      sampleRate: sr,
      lengthSamples: orig.length,
      durationMs: orig.length / sr * 1000,
    }, { startSample: k, deletedSamples: d });

    expect(result.stats).toMatchObject({
      clipsBefore: 7,
      clipsAfter: 6,
      clipsRemoved: 1,
      clipsJoined: 1,
      mutesBefore: 2,
      mutesAfter: 1,
      mutesRemoved: 1,
      mutesJoined: 1,
    });
    expect(result.doc.clips.map((c) => c.id)).toEqual(['c1', 'c2', 'c3', 'c4', 'c6-cross', 'c7-dup']);
    expect(result.doc.clips[0]).toMatchObject({ id: 'c1' });
    expect(result.doc.clips[5].sourceStartMs).toBe(result.doc.clips[0].sourceStartMs);
    expect(result.doc.clips[5].sourceEndMs).toBe(result.doc.clips[0].sourceEndMs); // 复用仍同区间
    expect(result.doc.mutes).toHaveLength(1);
    expect(result.doc.mutes[0]).toMatchObject({ id: 'm1-cross', person: '李四' });
  });

  it('换算后的毫秒经既有 floor 规则精确恢复预期样点区间（含浮点编码）', () => {
    const result = transformDocAcrossCut(doc, {
      sampleRate: sr,
      lengthSamples: orig.length,
      durationMs: (orig.length / sr) * 1000,
    }, { startSample: k, deletedSamples: d });
    const plan = buildExportPlan(result.doc, newSource);
    const expectedSegments: SampleSpan[] = [
      { startSample: 0, endSample: 13230 }, // c1 [0,300ms)
      { startSample: 17640, endSample: 30000 }, // c2 左幸存
      { startSample: 31075, endSample: 33280 }, // c3 右段前移
      { startSample: 29988, endSample: 30000 }, // c4 残段
      { startSample: 26460, endSample: 42100 }, // c6 跨口接拢
      { startSample: 0, endSample: 13230 }, // c7 复用
    ];
    expect(plan.segments).toEqual(expectedSegments);
    expect(plan.totalSamples).toBe(56677);
    expect(plan.muteSpans).toEqual([{ startSample: 28665, endSample: 31075 }]);
    expect(plan.clipCount).toBe(6);
  });

  it('按新稿从改稿样点渲染的成片与独立参考实现逐样点一致', () => {
    const result = transformDocAcrossCut(doc, {
      sampleRate: sr,
      lengthSamples: orig.length,
      durationMs: (orig.length / sr) * 1000,
    }, { startSample: k, deletedSamples: d });
    const plan = buildExportPlan(result.doc, newSource);
    const rendered = renderPlan(plan, cutSamples);

    // 独立参考：按计划区间直接拼改稿样点，静音区间写 0。
    const reference = new Int16Array(plan.totalSamples);
    let w = 0;
    for (const seg of plan.segments) {
      for (let i = seg.startSample; i < seg.endSample; i++) {
        const muted = plan.muteSpans.some((m) => i >= m.startSample && i < m.endSample);
        reference[w++] = muted ? 0 : cutSamples[i];
      }
    }
    expect(Array.from(rendered)).toEqual(Array.from(reference));

    // 关键样点的具体值（输出偏移见各段长度累计）。
    expect(rendered[0]).toBe(1000); // c1 首样点 = C[0] = O[0]
    expect(rendered[43447]).toBe(1000); // 复用段 c7 首样点
    expect(rendered[13230]).toBe(1140); // c2 首样点 = C[17640] = 1000+(17640%500)=1140
    expect(rendered[24255]).toBe(0); // c2 内落入静音 m1 的位置被写 0
    // c2 静音起点对应输出偏移 13230 + (28665-17640) = 24255
    expect(rendered[24255 + 100]).toBe(0);
  });

  it('终点贴新录音末尾时编码为 duration 同式，不丢末样点', () => {
    const sr = CUT_SR;
    // 长度 1 秒的周期样点；删掉末尾 1000 样点（k=43100）。
    const o = new Int16Array(sr);
    for (let i = 0; i < sr; i++) o[i] = (i % 30000) + 1;
    const tailCut: CutSelection = { startSample: sr - 1000, deletedSamples: 1000 };
    const tailDoc: EditDoc = { clips: [{ id: 'full', sourceStartMs: 0, sourceEndMs: 1000 }], mutes: [] };
    const out = transformDocAcrossCut(tailDoc, { sampleRate: sr, lengthSamples: sr, durationMs: 1000 }, tailCut);
    const newLen = sr - 1000;
    const plan = buildExportPlan(out.doc, { sampleRate: sr, lengthSamples: newLen, durationMs: (newLen / sr) * 1000 });
    expect(plan.segments[0]).toEqual({ startSample: 0, endSample: newLen });
    expect(out.doc.clips[0].sourceEndMs).toBe(encodeBoundaryMs(newLen, sr, true));
    expect(o.length).toBe(sr);
  });
});
