import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { win32 } from 'node:path';

interface BashResolutionOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  exec?: () => string;
}

let cached: string | Error | undefined;

export function resolveBash(options?: BashResolutionOptions): string {
  if (options) return findBash(options);
  if (typeof cached === 'string') return cached;
  if (cached) throw cached;
  try {
    return cached = findBash({});
  } catch (error) {
    if (error instanceof Error) cached = error;
    throw error;
  }
}

function absoluteWindowsPath(path: string): boolean {
  return win32.isAbsolute(path) && win32.parse(path).root.length > 1;
}

function findBash({ platform = process.platform, env = process.env, exists, exec }: BashResolutionOptions): string {
  if (platform !== 'win32') return 'bash';

  const envValue = (name: string) => Object.entries(env).find(([key]) => key.toLowerCase() === name)?.[1];
  const systemRoot = envValue('systemroot') || envValue('windir') || 'C:\\Windows';
  const windowsKey = (path: string) => win32.normalize(path).replace(/^\\\\\?\\/, '').toLowerCase();
  const systemDirs = ['System32', 'SysWOW64', 'Sysnative'].map(dir => `${windowsKey(win32.join(systemRoot, dir))}\\`);
  const allowed = (path: string) => {
    const key = windowsKey(path);
    return !key.includes('\\windowsapps\\') && !systemDirs.some(dir => key.startsWith(dir));
  };
  const isFile = exists ?? ((path: string) => {
    try {
      // A junction or symlink can also lead to the WSL launcher.
      const realPath = realpathSync.native(path);
      return allowed(realPath) && statSync(realPath).isFile();
    } catch {
      return false;
    }
  });
  const usable = (path: string) => allowed(path) && isFile(path);
  const gitBash = (root: string) => ['bin', 'usr\\bin'].map(dir => win32.join(root, dir, 'bash.exe')).find(usable);

  let gitExecPath: string | undefined;
  try {
    gitExecPath = (exec?.() ?? execFileSync('git.exe', ['--exec-path'], {
      env, encoding: 'utf8', timeout: 2_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    })).trim();
  } catch {
    // Git may be missing from PATH even when Bash is installed.
  }
  if (gitExecPath && absoluteWindowsPath(gitExecPath)) {
    const bash = gitBash(win32.join(gitExecPath, '..', '..', '..'));
    if (bash) return bash;
  }

  const pathDirs = (envValue('path') ?? '').split(';')
    .map(dir => win32.normalize(dir.trim().replace(/^"(.*)"$/, '$1')))
    .filter(absoluteWindowsPath);
  for (const dir of pathDirs) {
    if (!isFile(win32.join(dir, 'git.exe'))) continue;
    const root = /^(cmd|bin)$/i.test(win32.basename(dir)) ? win32.dirname(dir) : dir;
    const bash = gitBash(root);
    if (bash) return bash;
  }
  for (const [name, subdir] of [['programfiles', 'Git'], ['programfiles(x86)', 'Git'], ['localappdata', 'Programs\\Git']] as const) {
    const dir = envValue(name);
    if (!dir || !absoluteWindowsPath(dir)) continue;
    const bash = gitBash(win32.join(dir, subdir));
    if (bash) return bash;
  }
  const bash = pathDirs.map(dir => win32.join(dir, 'bash.exe')).find(usable);
  if (bash) return bash;

  const launcher = win32.join(systemRoot, 'System32', 'bash.exe');
  throw new Error(`No usable bash found: install Git for Windows (${launcher} is the WSL launcher and is not used)`);
}
