import { describe, expect, it } from 'vitest';
import { isWindowsLocalPath, sameWindowsPath, windowsPathWithin, windowsReadInput } from './codex-restricted-windows.ts';

const workdir = String.raw`C:\cezar\workdir`;
const nonlocalNames = [
  ['drive-relative', 'C:note.md'],
  ['root-relative', String.raw`\cezar\note.md`],
  ['UNC', String.raw`\\server\share\note.md`],
  ['device namespace', String.raw`\\?\C:\cezar\note.md`],
  ['alternate data stream', String.raw`C:\cezar\note.md:stream`],
  ['NUL', `${workdir}\0note.md`],
] as const;

describe('isWindowsLocalPath', () => {
  it.each(['C:\\', workdir, 'd:/cezar/note.md'])('accepts the drive-absolute path %j', (name) => {
    expect(isWindowsLocalPath(name)).toBe(true);
  });

  it.each([...nonlocalNames, ['relative', 'note.md']] as const)('rejects %s names', (_kind, name) => {
    expect(isWindowsLocalPath(name)).toBe(false);
  });
});

describe('sameWindowsPath', () => {
  it('compares local paths after normalizing case, separators and dot segments', () => {
    expect(sameWindowsPath(workdir, 'c:/CEZAR/files/.././WORKDIR')).toBe(true);
  });

  it('distinguishes different drives and directories', () => {
    expect(sameWindowsPath(workdir, String.raw`D:\cezar\workdir`)).toBe(false);
    expect(sameWindowsPath(workdir, `${workdir}-old`)).toBe(false);
  });

  it('requires local paths even when both names match', () => {
    const share = String.raw`\\server\share\workdir`;
    expect(sameWindowsPath(share, share)).toBe(false);
  });
});

describe('windowsPathWithin', () => {
  it('includes the root itself and case-insensitive descendants', () => {
    expect(windowsPathWithin(workdir, workdir)).toBe(true);
    expect(windowsPathWithin(workdir, 'c:/CEZAR/WORKDIR/notes/./note.md')).toBe(true);
  });

  it.each([
    ['a sibling with the same prefix', `${workdir}-old\\note.md`],
    ['a path that traverses up to the parent', `${workdir}\\..\\note.md`],
    ['a path on another drive', String.raw`D:\cezar\workdir\note.md`],
  ])('excludes %s', (_kind, name) => {
    expect(windowsPathWithin(workdir, name)).toBe(false);
  });
});

describe('windowsReadInput', () => {
  it('resolves relative input against the supplied Windows working directory', () => {
    expect(windowsReadInput(workdir, 'notes/../files/note.md')).toBe(`${workdir}\\files\\note.md`);
  });

  it('normalizes a drive-absolute input independently of the working directory', () => {
    expect(windowsReadInput(workdir, 'D:/notes/./note.md')).toBe(String.raw`D:\notes\note.md`);
  });

  it.each(nonlocalNames)('rejects %s input before resolving it', (_kind, name) => {
    expect(() => windowsReadInput(workdir, name)).toThrow(new Error('Read requires a local Windows path'));
  });

  it('requires a drive-absolute working directory', () => {
    expect(() => windowsReadInput('C:workdir', 'note.md')).toThrow(new Error('Read requires a local Windows path'));
  });
});
