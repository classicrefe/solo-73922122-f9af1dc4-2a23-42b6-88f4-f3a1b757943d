/**
 * 删节版核对：流式读取新 WAV，分块计算前缀/后缀公共样点，
 * 求出全部可行删口起点。
 *
 * 内存约束：核对期间从不一次性读入新文件，也不保留它的样点数组；
 * 每次只读固定大小的块（默认 262144 样点 = 512 KiB PCM16，外加 44 字节头），
 * 因此读取缓冲大小不随录音时长增长。原声样点已在页面内存中（既有设计）。
 *
 * 文件约束（比普通载入更严格）：必须是标准 44 字节头、data 紧接头部、
 * 无额外块/尾随字节的非空单声道 PCM16 WAV，且采样率与原声相同。
 */

import { cutRangeFromCommon } from './cut';
import type { CutVerification } from './cut';

export type { CutVerification } from './cut';

export const CUT_HEADER_BYTES = 44;
/** 每个读取块的样点数（固定上限，与时长无关）。 */
export const DEFAULT_CHUNK_SAMPLES = 262_144;

export class CutVerifyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CutVerifyError';
  }
}

/** 核对被新的选择 / 更换原声作废时抛出，调用方应静默丢弃结果。 */
export class CutVerifyAborted extends Error {
  constructor() {
    super('删节版核对已作废。');
    this.name = 'CutVerifyAborted';
  }
}

/** 可分块读取的文件抽象（浏览器 File 或测试中的内存缓冲均可）。 */
export interface CutFileReader {
  readonly name: string;
  readonly size: number;
  /** 读取 [offset, offset + length) 字节；实现必须只返回请求长度的缓冲。 */
  readAt(offset: number, length: number): Promise<ArrayBuffer>;
}

/** 浏览器 File → 定长切片读取器（不调用 file.arrayBuffer() 整读）。 */
export function fileCutReader(file: File): CutFileReader {
  return {
    name: file.name,
    size: file.size,
    async readAt(offset: number, length: number): Promise<ArrayBuffer> {
      if (length <= 0) return new ArrayBuffer(0);
      return await file.slice(offset, offset + length).arrayBuffer();
    },
  };
}

function fourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

export interface StrictCutHeader {
  sampleRate: number;
  dataBytes: number;
  sampleCount: number;
}

/**
 * 严格校验标准 44 字节头。任何不符合都抛 CutVerifyError 并带可读原因。
 * 入参为恰好（至少）前 44 字节。
 */
export function parseStrictCutHeader(bytes: ArrayBuffer, expectedSampleRate: number): StrictCutHeader {
  if (bytes.byteLength < CUT_HEADER_BYTES) {
    throw new CutVerifyError('删节版文件不足 44 字节，不是标准 44 字节头的 WAV。');
  }
  const view = new DataView(bytes, 0, CUT_HEADER_BYTES);

  if (fourCC(view, 0) !== 'RIFF' || fourCC(view, 8) !== 'WAVE') {
    throw new CutVerifyError('删节版不是 WAV 文件（缺少 RIFF/WAVE 标识）。');
  }
  if (fourCC(view, 12) !== 'fmt ' || view.getUint32(16, true) !== 16) {
    throw new CutVerifyError('删节版的 fmt 块不是标准 16 字节 PCM 格式块（要求标准 44 字节头）。');
  }
  if (fourCC(view, 36) !== 'data') {
    throw new CutVerifyError('删节版在 44 字节处不是 data 块：必须是标准 44 字节头、data 紧接其后的 WAV。');
  }

  const audioFormat = view.getUint16(20, true);
  if (audioFormat !== 1) {
    if (audioFormat === 0xfffe) {
      throw new CutVerifyError('删节版为 WAVE_FORMAT_EXTENSIBLE，仅接受标准 PCM16，请重新导出为普通 PCM。');
    }
    throw new CutVerifyError(`删节版仅支持未压缩 PCM，当前编码格式号为 ${audioFormat}。`);
  }

  const channels = view.getUint16(22, true);
  if (channels !== 1) {
    throw new CutVerifyError(`删节版必须是单声道，当前为 ${channels} 声道。`);
  }

  const sampleRate = view.getUint32(24, true);
  if (sampleRate !== expectedSampleRate) {
    throw new CutVerifyError(
      `删节版采样率为 ${sampleRate.toLocaleString('zh-CN')} Hz，与原声 ${expectedSampleRate.toLocaleString('zh-CN')} Hz 不一致；新文件必须与原声使用相同采样率。`,
    );
  }

  const byteRate = view.getUint32(28, true);
  const blockAlign = view.getUint16(32, true);
  const bitsPerSample = view.getUint16(34, true);
  if (bitsPerSample !== 16) {
    throw new CutVerifyError(`删节版必须是 16-bit PCM（PCM16），当前为 ${bitsPerSample}-bit。`);
  }
  if (blockAlign !== 2 || byteRate !== sampleRate * 2) {
    throw new CutVerifyError('删节版头部的字节率 / 块对齐字段不符合单声道 PCM16（标准 44 字节头）。');
  }

  const riffSize = view.getUint32(4, true);
  const dataBytes = view.getUint32(40, true);
  if (dataBytes === 0) {
    throw new CutVerifyError('删节版为空：data 块没有任何样点（要求非空）。');
  }
  if (dataBytes % 2 !== 0) {
    throw new CutVerifyError('删节版 data 块字节数为奇数，不是完整的 PCM16 样点。');
  }
  if (riffSize !== 36 + dataBytes) {
    throw new CutVerifyError(
      `删节版 RIFF 头长度字段（${riffSize}）与 data 长度（${dataBytes}）不匹配，不是标准 44 字节头 WAV。`,
    );
  }

  return { sampleRate, dataBytes, sampleCount: Math.floor(dataBytes / 2) };
}

export interface VerifyCutOptions {
  /** 当前原声样点（完整在内存中，属既有设计）。 */
  originalSamples: Int16Array;
  /** 原声采样率（新文件必须相同）。 */
  sampleRate: number;
  /** 块大小（样点），测试可调小以验证分块；默认固定上限。 */
  chunkSamples?: number;
  /** 作废信号：每次读块前后检查。 */
  signal?: { aborted: boolean };
  onProgress?: (phase: 'header' | 'prefix' | 'suffix', doneSamples: number, totalSamples: number) => void;
  /** 每块之间让出主线程（也便于测试插入延迟）。 */
  yieldToHost?: () => Promise<void>;
}

function defaultYield(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function throwIfAborted(signal?: { aborted: boolean }): void {
  if (signal?.aborted) throw new CutVerifyAborted();
}

/**
 * 流式核对删节版。成功返回完整可行起点范围；
 * 格式不符 / 长度关系不可能 / 逐样点不存在任何删口时抛 CutVerifyError。
 */
export async function verifyCutFile(
  reader: CutFileReader,
  options: VerifyCutOptions,
): Promise<CutVerification> {
  const { originalSamples, sampleRate } = options;
  const chunkSamples = options.chunkSamples ?? DEFAULT_CHUNK_SAMPLES;
  const yieldToHost = options.yieldToHost ?? defaultYield;
  const signal = options.signal;

  // 1) 只读 44 字节头并严格校验。
  throwIfAborted(signal);
  const headerBuffer = await reader.readAt(0, CUT_HEADER_BYTES);
  throwIfAborted(signal);
  const header = parseStrictCutHeader(headerBuffer, sampleRate);

  // 文件总长度必须恰好是 44 + data（标准头、无额外块/尾随）。
  if (reader.size !== CUT_HEADER_BYTES + header.dataBytes) {
    throw new CutVerifyError(
      `删节版不是标准 44 字节头布局：data 声明 ${header.dataBytes} 字节，文件实际 ${reader.size} 字节，头部之后存在额外块或尾随数据。`,
    );
  }

  const n = originalSamples.length;
  const m = header.sampleCount;
  if (m === n) {
    throw new CutVerifyError('删节版与原声样点数完全相同，没有删去任何连续样点（删节版必须比原声短）。');
  }
  if (m > n) {
    throw new CutVerifyError(
      `删节版有 ${m.toLocaleString('zh-CN')} 个样点，比原声的 ${n.toLocaleString('zh-CN')} 个还长，不可能是从原声删去一段后的结果。`,
    );
  }
  const d = n - m;

  // 2) 前缀公共长度 LCP：从文件头之后分块正向读，与原声同下标比较。
  let lcp = 0;
  prefixLoop: for (let start = 0; start < m; start += chunkSamples) {
    throwIfAborted(signal);
    const end = Math.min(m, start + chunkSamples);
    const count = end - start;
    const bytes = await reader.readAt(CUT_HEADER_BYTES + start * 2, count * 2);
    throwIfAborted(signal);
    const view = new DataView(bytes);
    for (let i = 0; i < count; i++) {
      if (view.getInt16(i * 2, true) !== originalSamples[start + i]) {
        lcp = start + i;
        break prefixLoop;
      }
    }
    lcp = end;
    options.onProgress?.('prefix', end, m);
    await yieldToHost();
  }

  // 3) 后缀公共长度 LCS：从文件尾分块反向读。
  //    对齐关系为 C[j] == O[j + d]（删口 k 右侧整体前移 d）。
  let lcs = 0;
  suffixLoop: for (let end = m; end > 0; ) {
    throwIfAborted(signal);
    const start = Math.max(0, end - chunkSamples);
    const count = end - start;
    const bytes = await reader.readAt(CUT_HEADER_BYTES + start * 2, count * 2);
    throwIfAborted(signal);
    const view = new DataView(bytes);
    for (let i = count - 1; i >= 0; i--) {
      const j = start + i;
      if (view.getInt16(i * 2, true) !== originalSamples[j + d]) {
        break suffixLoop;
      }
      lcs += 1;
    }
    options.onProgress?.('suffix', lcs, m);
    await yieldToHost();
    end = start;
  }

  const range = cutRangeFromCommon(lcp, lcs, n, m);
  if (!range) {
    throw new CutVerifyError(
      `逐样点核对未通过：找不到「从原声删去一段连续样点」后与删节版完全相同的删口` +
        `（前缀一致 ${lcp.toLocaleString('zh-CN')} 样点，后缀一致 ${lcs.toLocaleString('zh-CN')} 样点，删除长度应为 ${d.toLocaleString('zh-CN')} 样点）。`,
    );
  }

  return { ...range, sampleRate };
}
