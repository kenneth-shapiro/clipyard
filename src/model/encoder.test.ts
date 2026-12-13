import { describe, expect, it } from 'vitest';
import { resolveEncoder } from '../state/store';

describe('resolveEncoder', () => {
  it('picks VideoToolbox on a Mac that has it', () => {
    const support = { video: ['libx264', 'libx265', 'h264_videotoolbox', 'hevc_videotoolbox'], mp3: true };
    expect(resolveEncoder('h264', 'auto', support)).toBe('h264_videotoolbox');
    expect(resolveEncoder('hevc', 'auto', support)).toBe('hevc_videotoolbox');
    expect(resolveEncoder('hevc', 'apple', null)).toBe('hevc_videotoolbox');
  });
  it('keeps the Windows choices unchanged', () => {
    const support = { video: ['libx264', 'h264_nvenc', 'h264_amf'], mp3: true };
    expect(resolveEncoder('h264', 'auto', support)).toBe('h264_nvenc');
    expect(resolveEncoder('h264', 'auto', { video: ['libx264'], mp3: true })).toBe('libx264');
  });
});
