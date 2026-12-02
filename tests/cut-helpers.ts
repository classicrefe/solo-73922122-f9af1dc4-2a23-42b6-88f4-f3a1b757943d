/**
 * 删节版功能测试共用的 WAV 构造 / 读取工具（不是 *.test.ts，不会被 vitest 收集）。
 */
import { encodeWavPCM16 } from '../src/wav';

export const CUT_SR = 44100;

export interface SilenceAmbiguity {
  samples: Int16Array;
  sampleRate: number;
  /** 前缀音段长度（样点） */
  prefix: number;
  /** 连续静音段长度（样点） */
  silence: number;
  /** 后缀音段长度（样点） */
  suffix: number;
  length: number;
}

/**
 * 构造「前缀有信号 + 一段连续静音（全 0）+ 后缀有信号」的原声。
 * 从静音段中删掉任意 d 个零样点，都会产生一整段连续的可行删口起点。
 */
export function buildSilenceAmbiguityOriginal(
  opts: { prefixMs?: number; silenceMs?: number; suffixMs?: number; sampleRate?: number } = {},
): SilenceAmbiguity {
  const sampleRate = opts.sampleRate ?? CUT_SR;
  const prefix = Math.round(((opts.prefixMs ?? 500) / 1000) * sampleRate);
  const silence = Math.round(((opts.silenceMs ?? 500) / 1000) * sampleRate);
  const suffix = Math.round(((opts.suffixMs ?? 500) / 1000) * sampleRate);
  const samples = new Int16Array(prefix + silence + suffix);
  for (let i = 0; i < prefix; i++) samples[i] = 1000 + (i % 500);
  for (let i = 0; i < silence; i++) samples[prefix + i] = 0;
  for (let i = 0; i < suffix; i++) samples[prefix + silence + i] = 2000 + (i % 700);
  return { samples, sampleRate, prefix, silence, suffix, length: samples.length };
}

/** 从原声删除连续样点 [start, start + deleted)，返回删节版样点。 */
export function deleteSegment(original: Int16Array, start: number, deleted: number): Int16Array {
  const cut = new Int16Array(original.length - deleted);
  cut.set(original.subarray(0, start), 0);
  cut.set(original.subarray(start + deleted), start);
  return cut;
}

/** 与 app.test 相同的周期样点 WAV（值 = i mod 30000 + 1，保证非零且有周期性）。 */
export function makePatternSamples(durationMs = 2000, sampleRate = CUT_SR): Int16Array {
  const count = Math.round((durationMs / 1000) * sampleRate);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) samples[i] = (i % 30000) + 1;
  return samples;
}

export function wavFile(samples: Int16Array, sampleRate = CUT_SR, name = '删节版.wav'): File {
  return new File([encodeWavPCM16(samples, sampleRate)], name, { type: 'audio/wav' });
}

/** 灵活构造带各种格式问题的 WAV 缓冲（默认标准 44 字节头）。 */
export function buildWavBuffer(opts: {
  sampleRate?: number;
  channels?: number;
  bits?: number;
  audioFormat?: number;
  sampleCount?: number;
  sampleValue?: (i: number) => number;
  trailingBytes?: number;
} = {}): ArrayBuffer {
  const {
    sampleRate = CUT_SR,
    channels = 1,
    bits = 16,
    audioFormat = 1,
    sampleCount = 1000,
    sampleValue = (i) => i - 500,
    trailingBytes = 0,
  } = opts;
  const blockAlign = (channels * bits) / 8;
  const dataBytes = sampleCount * blockAlign;
  const buffer = new ArrayBuffer(44 + dataBytes + trailingBytes);
  const view = new DataView(buffer);
  const str = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes + trailingBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, audioFormat, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bits, true);
  str(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < sampleCount; i++) {
    for (let ch = 0; ch < channels; ch++) {
      view.setInt16(44 + (i * channels + ch) * 2, bits === 16 ? sampleValue(i) : 0, true);
    }
  }
  return buffer;
}

/** 基于 ArrayBuffer 的分块读取器，并记录每次读取长度（验证缓冲有界）。 */
export function bufferReader(buffer: ArrayBuffer, name = '删节版.wav') {
  const readLengths: number[] = [];
  return {
    readLengths,
    reader: {
      name,
      size: buffer.byteLength,
      async readAt(offset: number, length: number): Promise<ArrayBuffer> {
        readLengths.push(length);
        return buffer.slice(offset, offset + length);
      },
    },
  };
}

/** 暴力枚举所有候选删口起点（小数组用），返回全部可行 k。 */
export function exhaustiveFeasibleStarts(original: Int16Array, draft: Int16Array): number[] {
  const n = original.length;
  const m = draft.length;
  const d = n - m;
  const out: number[] = [];
  if (d <= 0) return out;
  for (let k = 0; k <= m; k++) {
    let ok = true;
    for (let j = 0; j < k; j++) {
      if (original[j] !== draft[j]) { ok = false; break; }
    }
    if (!ok) continue;
    for (let j = k; j < m; j++) {
      if (original[j + d] !== draft[j]) { ok = false; break; }
    }
    if (ok) out.push(k);
  }
  return out;
}
