import { describe, expect, it, vi } from 'vitest';
import { resolveBash } from './bash-path.ts';

function windows(env: NodeJS.ProcessEnv, files: string[], gitExecPath?: string) {
  const paths = new Set(files.map(file => file.toLowerCase()));
  return {
    platform: 'win32' as const,
    env,
    exists: (path: string) => paths.has(path.toLowerCase()),
    exec: () => {
      if (!gitExecPath) throw new Error('git unavailable');
      return `${gitExecPath}\r\n`;
    },
  };
}

describe('resolveBash', () => {
  it.each(['linux', 'darwin'] as const)('uses bare bash on %s', platform => {
    const exec = vi.fn();
    const exists = vi.fn();
    expect(resolveBash({ platform, exec, exists })).toBe('bash');
    expect(exec).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
  });

  it.each(['bin', 'usr\\bin'])("finds Git's %s bash from git --exec-path", bin => {
    const bash = `C:\\Program Files\\Git\\${bin}\\bash.exe`;
    expect(resolveBash(windows(
      { Path: 'D:\\Other\\bin' },
      [bash, 'D:\\Other\\bin\\bash.exe'],
      'C:/Program Files/Git/mingw64/libexec/git-core',
    ))).toBe(bash);
  });

  it('finds Git Bash from a git.exe on PATH before checking standard locations', () => {
    expect(resolveBash(windows(
      { pAtH: '"D:/Portable Git/cmd"', ProgramFiles: 'C:\\Program Files' },
      ['D:\\Portable Git\\cmd\\git.exe', 'D:\\Portable Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\bin\\bash.exe'],
    ))).toBe('D:\\Portable Git\\bin\\bash.exe');
  });

  it.each([
    ['ProgramFiles', 'C:\\Program Files', 'Git'],
    ['ProgramFiles(x86)', 'C:\\Program Files (x86)', 'Git'],
    ['LOCALAPPDATA', 'D:\\AppData\\Local', 'Programs\\Git'],
  ] as const)('finds Git Bash under %s before other PATH entries', (name, dir, git) => {
    const bash = `${dir}\\${git}\\bin\\bash.exe`;
    expect(resolveBash(windows({ [name]: dir, PATH: 'D:\\msys64\\usr\\bin' }, [
      bash, 'D:\\msys64\\usr\\bin\\bash.exe',
    ]))).toBe(bash);
  });

  it('skips Windows launchers and app aliases on PATH', () => {
    const dirs = [
      'D:/WINDOWS/System32', 'D:\\Windows\\SysWOW64', 'D:\\Windows\\Sysnative',
      'D:\\AppData\\Local\\Microsoft\\WindowsApps', 'D:\\msys64\\usr\\bin',
    ];
    expect(resolveBash(windows(
      { SystemRoot: 'D:\\Windows', PATH: dirs.join(';') },
      dirs.map(dir => `${dir.replaceAll('/', '\\')}\\bash.exe`),
    ))).toBe('D:\\msys64\\usr\\bin\\bash.exe');
  });

  it('reports how to get Bash when only the WSL launcher exists', () => {
    expect(() => resolveBash(windows(
      { PATH: 'C:\\Windows\\System32' }, ['C:\\Windows\\System32\\bash.exe'],
    ))).toThrow('No usable bash found: install Git for Windows (C:\\Windows\\System32\\bash.exe is the WSL launcher and is not used)');
  });
});
