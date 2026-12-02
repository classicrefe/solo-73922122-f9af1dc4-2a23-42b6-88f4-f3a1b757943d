import { describe, expect, it } from 'vitest';
import { encodeWavPCM16 } from '../src/wav';
import { CutVerifyAborted, CutVerifyError, fileCutReader, verifyCutFile } from '../src/cutVerify';
import {
  buildSilenceAmbiguityOriginal,
  buildWavBuffer,
  bufferReader,
  deleteSegment,
  makePatternSamples,
  wavFile,
  CUT_SR,
} from './cut-helpers';

const noYield = async () => {};

describe('verifyCutFile 流式核对', () => {
  it('连续静音多删口：返回完整可行区间，且分块读取缓冲有固定上限', async () => {
    const orig = buildSilenceAmbiguityOriginal();
    const d = 2000;
    const cut = deleteSegment(orig.samples, orig.prefix + 500, d);
    const buffer = encodeWavPCM16(cut, CUT_SR);
    const { reader, readLengths } = bufferReader(buffer, '删节版.wav');

    const result = await verifyCutFile(reader, {
      originalSamples: orig.samples,
      sampleRate: CUT_SR,
      chunkSamples: 4096, // 故意调小，制造多个读取块
      yieldToHost: noYield,
    });

    expect(result.minStart).toBe(orig.prefix); // 22050
    expect(result.maxStart).toBe(orig.prefix + orig.silence - d); // 42100
    expect(result.deletedSamples).toBe(d);
    expect(result.draftLength).toBe(cut.length);
    expect(result.sampleRate).toBe(CUT_SR);

    // 至少读了头 + 多个数据块；任何一次读取都不超过「头 44 / 块 4096 样点 = 8192 字节」。
    expect(readLengths.length).toBeGreaterThan(4);
    expect(Math.max(...readLengths)).toBeLessThanOrEqual(8192);
    expect(readLengths[0]).toBe(44);
    // 总读取字节覆盖整个文件（头 + 全部 data；前缀可能提前停止，但后缀会扫到尾）。
    const totalRead = readLengths.reduce((a, b) => a + b, 0);
    expect(totalRead).toBeGreaterThanOrEqual(buffer.byteLength - 8192);
  });

  it('通过真实 File.slice 读取器核对（浏览器路径）', async () => {
    const orig = buildSilenceAmbiguityOriginal({ prefixMs: 300, silenceMs: 300, suffixMs: 300 });
    const d = 1200;
    const cut = deleteSegment(orig.samples, orig.prefix + 100, d);
    const file = wavFile(cut, CUT_SR, 'archivist-cut.wav');
    const result = await verifyCutFile(fileCutReader(file), {
      originalSamples: orig.samples,
      sampleRate: CUT_SR,
      yieldToHost: noYield,
    });
    expect(result.minStart).toBe(orig.prefix);
    expect(result.maxStart).toBe(orig.prefix + orig.silence - d);
    expect(result.maxStart - result.minStart + 1).toBe(orig.silence - d + 1);
  });

  it('周期样点唯一删口也能定位', async () => {
    const o = makePatternSamples(2000);
    const k = 1000;
    const d = 500;
    const c = deleteSegment(o, k, d);
    const { reader } = bufferReader(encodeWavPCM16(c, CUT_SR));
    const result = await verifyCutFile(reader, {
      originalSamples: o,
      sampleRate: CUT_SR,
      yieldToHost: noYield,
    });
    expect(result.minStart).toBe(k);
    expect(result.maxStart).toBe(k);
  });

  it('无关录音（同长度量级但内容不同）逐样点核对失败并给出原因', async () => {
    const orig = buildSilenceAmbiguityOriginal();
    const wrong = new Int16Array(52920); // 1.2s，长度关系对应删 13230 样点
    let seed = 999;
    for (let i = 0; i < wrong.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      wrong[i] = (seed % 2001) - 1000;
    }
    const { reader } = bufferReader(encodeWavPCM16(wrong, CUT_SR), '错选的录音.wav');
    await expect(
      verifyCutFile(reader, { originalSamples: orig.samples, sampleRate: CUT_SR, yieldToHost: noYield }),
    ).rejects.toMatchObject({ name: 'CutVerifyError' });
    await expect(
      verifyCutFile(reader, { originalSamples: orig.samples, sampleRate: CUT_SR, yieldToHost: noYield }),
    ).rejects.toThrow(/逐样点核对未通过/);
  });

  it('拒绝不足 44 字节的文件', async () => {
    const orig = makePatternSamples(500);
    const { reader } = bufferReader(new ArrayBuffer(20));
    await expect(
      verifyCutFile(reader, { originalSamples: orig, sampleRate: CUT_SR, yieldToHost: noYield }),
    ).rejects.toThrow(/不足 44 字节/);
  });

  it('拒绝非 RIFF/WAVE', async () => {
    const orig = makePatternSamples(500);
    const { reader } = bufferReader(new Uint8Array(64).buffer);
    await expect(
      verifyCutFile(reader, { originalSamples: orig, sampleRate: CUT_SR, yieldToHost: noYield }),
    ).rejects.toThrow(/不是 WAV/);
  });

  it('拒绝立体声删节版', async () => {
    const orig = makePatternSamples(500);
    const buf = buildWavBuffer({ channels: 2, sampleCount: 1000 });
    const { reader } = bufferReader(buf);
    await expect(
      verifyCutFile(reader, { originalSamples: orig, sampleRate: CUT_SR, yieldToHost: noYield }),
    ).rejects.toThrow(/单声道/);
  });

  it('拒绝 24-bit PCM', async () => {
    const orig = makePatternSamples(500);
    const buf = buildWavBuffer({ bits: 24, sampleCount: 1000 });
    const { reader } = bufferReader(buf);
    await expect(
      verifyCutFile(reader, { originalSamples: orig, sampleRate: CUT_SR, yieldToHost: noYield }),
    ).rejects.toThrow(/PCM16|16-bit/);
  });

  it('拒绝采样率与原声不一致', async () => {
    const orig = makePatternSamples(500, 48000);
    const buf = buildWavBuffer({ sampleRate: 44100, sampleCount: 1000 });
    const { reader } = bufferReader(buf);
    await expect(
      verifyCutFile(reader, { originalSamples: orig, sampleRate: 48000, yieldToHost: noYield }),
    ).rejects.toThrow(/采样率.*不一致/);
  });

  it('拒绝 data 块后带额外尾随字节（非标准 44 字节头布局）', async () => {
    const orig = makePatternSamples(2000);
    const buf = buildWavBuffer({ sampleCount: 44100, trailingBytes: 16 });
    const { reader } = bufferReader(buf);
    await expect(
      verifyCutFile(reader, { originalSamples: orig, sampleRate: CUT_SR, yieldToHost: noYield }),
    ).rejects.toThrow(/标准 44 字节头/);
  });

  it('拒绝空 data（非空约束）', async () => {
    const orig = makePatternSamples(500);
    const { reader } = bufferReader(encodeWavPCM16(new Int16Array(0), CUT_SR));
    await expect(
      verifyCutFile(reader, { originalSamples: orig, sampleRate: CUT_SR, yieldToHost: noYield }),
    ).rejects.toThrow(/为空/);
  });

  it('删节版与原声等长 / 更长时拒绝', async () => {
    const o = makePatternSamples(1000);
    const same = bufferReader(encodeWavPCM16(makePatternSamples(1000), CUT_SR));
    await expect(
      verifyCutFile(same.reader, { originalSamples: o, sampleRate: CUT_SR, yieldToHost: noYield }),
    ).rejects.toThrow(/没有删去任何连续样点/);

    const longer = bufferReader(encodeWavPCM16(makePatternSamples(2000), CUT_SR));
    await expect(
      verifyCutFile(longer.reader, { originalSamples: o, sampleRate: CUT_SR, yieldToHost: noYield }),
    ).rejects.toThrow(/还长/);
  });

  it('信号已作废时抛 CutVerifyAborted（调用方静默丢弃）', async () => {
    const orig = buildSilenceAmbiguityOriginal();
    const cut = deleteSegment(orig.samples, 1000, 500);
    const { reader } = bufferReader(encodeWavPCM16(cut, CUT_SR));
    const controller = new AbortController();
    controller.abort();
    await expect(
      verifyCutFile(reader, {
        originalSamples: orig.samples,
        sampleRate: CUT_SR,
        signal: controller.signal,
        yieldToHost: noYield,
      }),
    ).rejects.toBeInstanceOf(CutVerifyAborted);
    // CutVerifyError 是普通核对失败，不应被当成作废。
    expect(new CutVerifyError('x').name).toBe('CutVerifyError');
  });
});
