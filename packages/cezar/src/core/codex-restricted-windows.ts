import { execFile, execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, ftruncateSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { CodexToolPolicyError } from './codex-tool-policy.ts';
import { shimTarget } from './windows-shim.ts';

// Exclude drive-relative, UNC, device and alternate stream names from the local boundary.
export function isWindowsLocalPath(path: string): boolean {
  return /^[a-z]:[\\/][^:\0]*$/i.test(path);
}

export function sameWindowsPath(a: string, b: string): boolean {
  return isWindowsLocalPath(a) && isWindowsLocalPath(b) && win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();
}

export function sameWindowsFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.isFile() && b.isFile() && a.ino !== 0n && a.dev !== 0n && a.ino === b.ino && a.dev === b.dev;
}

export const WINDOWS_SHELL_EXPANSION = /%[a-z_][a-z0-9_()]*%/i;

export function windowsPathWithin(root: string, path: string): boolean {
  const rel = win32.relative(root, path);
  return rel === '' || (!win32.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\'));
}

/** Check the input before resolve can turn a drive-relative name into a local absolute path. */
export function windowsReadInput(cwd: string, path: string): string {
  if (!isWindowsLocalPath(cwd) || (!isWindowsLocalPath(path) && /^[\\/]|[:\0]/.test(path))) {
    throw new Error('Read requires a local Windows path');
  }
  return win32.resolve(cwd, path);
}

/** Use exact prefixes only on canonical paths: NTFS can distinguish names by case. */
export function windowsReadWithin(root: string, path: string): boolean {
  return isWindowsLocalPath(root) && isWindowsLocalPath(path)
    && (path === root || path.startsWith(root.endsWith('\\') ? root : `${root}\\`));
}

// Windows lstat recognizes symlinks and junctions, but other reparse tags can look like files
// or directories in Node. Inspect the actual attribute of every component, from the drive down.
const INSPECT_READ_PATH = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
$paths = ConvertFrom-Json $env:CEZ_CODEX_STATE_PATHS
if ([IO.DriveInfo]::new($paths[0]).DriveType -in @('Network', 'NoRootDirectory', 'Unknown')) { exit 3 }
foreach ($path in $paths) {
  if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { exit 2 }
}
`, 'utf16le').toString('base64');

const execFileAsync = promisify(execFile);

async function verifyWindowsReadPath(path: string): Promise<void> {
  const paths = [path];
  while (win32.dirname(paths[0]!) !== paths[0]) paths.unshift(win32.dirname(paths[0]!));
  try {
    const { file, args, options } = windowsInspector(INSPECT_READ_PATH, paths);
    await execFileAsync(file, args, options);
  } catch (error) {
    throw new Error((error as { code?: number }).code === 2
      ? 'Read refuses a Windows reparse point' : 'the local Windows file path could not be verified');
  }
}

/** A manager root must be the directory cezar created, with no redirected component. */
export async function canonicalWindowsManagerReadRoot(root: string): Promise<string | undefined> {
  if (!isWindowsLocalPath(root)) return undefined;
  try {
    if (!(await lstat(root)).isDirectory()) return undefined;
    await verifyWindowsReadPath(root);
    const canonical = await realpath(root);
    return isWindowsLocalPath(canonical) ? canonical : undefined;
  } catch {
    return undefined;
  }
}

/** Both Windows file readers use the same checked handle. Paths and roots arrive as local input. */
export async function openWindowsRead(input: string, roots: readonly string[], outside: string) {
  if (!isWindowsLocalPath(input)) throw new Error('Read requires a local Windows path');
  await verifyWindowsReadPath(input);
  const absolute = await realpath(input);
  if (!roots.some(root => windowsReadWithin(root, absolute))) throw new Error(outside);
  const before = await lstat(absolute, { bigint: true });
  if (!before.isFile()) throw new Error('Read requires a regular Windows file');
  const file = await open(absolute, 'r');
  try {
    await verifyWindowsReadPath(input);
    const current = await realpath(input);
    const opened = await file.stat({ bigint: true });
    if (current !== absolute || !sameWindowsFile(before, opened) || !sameWindowsFile(opened, await lstat(current, { bigint: true }))) {
      throw new Error('the Windows file changed during open');
    }
    if (opened.nlink !== 1n) throw new Error('Read requires a Windows file with exactly one link');
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

function fileInfo(path: string): BigIntStats | undefined {
  try { return lstatSync(path, { bigint: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Local host PATH only. Never let libuv resolve a bare program against the checkout. */
export function resolveWindowsExecutable(bin: string, path: string, excluded: readonly string[] = []): string | undefined {
  const candidates = isWindowsLocalPath(bin) ? [bin] : /^[a-z0-9_-]+$/i.test(bin)
    ? path.split(';').map(entry => entry.replace(/^"(.*)"$/, '$1')).filter(isWindowsLocalPath).map(dir => win32.join(dir, `${bin}.exe`)) : [];
  for (const candidate of candidates) {
    if (win32.extname(candidate).toLowerCase() !== '.exe') continue;
    try {
      const actual = realpathSync.native(candidate);
      if (!isWindowsLocalPath(actual) || win32.extname(actual).toLowerCase() !== '.exe') continue;
      if (statSync(actual).isFile() && !excluded.some(root => [candidate, actual].some(file => windowsPathWithin(root, file)))) return actual;
    } catch { /* not a local executable */ }
  }
  return undefined;
}

export function resolveWindowsCodexBinary(bin: string, roots: readonly string[]): string {
  // A configured absolute binary/script is a host override, as on the other platforms.
  if (isWindowsLocalPath(bin)) return bin;
  if (!/^[a-z0-9_-]+$/i.test(bin)) throw new CodexToolPolicyError('the Windows Codex executable could not be verified');
  const hostPath = process.env.PATH ?? '';
  const excluded = roots.flatMap(root => {
    try { return [win32.resolve(root), realpathSync.native(root)]; } catch { return [win32.resolve(root)]; }
  });
  const native = resolveWindowsExecutable(bin, hostPath, excluded);
  if (native) return native;
  // A global npm installation may expose only codex.cmd. Recognize its launcher without running the shim.
  for (const entry of hostPath.split(';')) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!isWindowsLocalPath(dir)) continue;
    try {
      const shim = realpathSync.native(win32.join(dir, `${bin}.cmd`));
      const target = shimTarget(shim);
      if (!target || ![shim, realpathSync.native(target.path)].every(path => isWindowsLocalPath(path) && !excluded.some(root => windowsPathWithin(root, path)))) continue;
      return realpathSync.native(target.path);
    } catch { /* not an installed npm shim */ }
  }
  throw new CodexToolPolicyError('a Windows Codex executable could not be found on the host PATH');
}

// Node's Windows chmod has no ACL equivalent. Check the inherited ACL by SID, independent of
// Windows language, and check the same managed config sources as Codex 0.171.0 before spawning it.
const INSPECT_STATE = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
$private = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
foreach ($path in (ConvertFrom-Json $env:CEZ_CODEX_STATE_PATHS)) {
  $item = Get-Item -LiteralPath $path -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 2 }
  $acl = Get-Acl -LiteralPath $path
  $sid = [Security.Principal.SecurityIdentifier]
  if ($private -notcontains $acl.GetOwner($sid).Value -or !$acl.AreAccessRulesCanonical) { exit 2 }
  foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
    if ($rule.AccessControlType -eq 'Allow' -and $private -notcontains $rule.IdentityReference.Value) { exit 2 }
  }
}
$root = [Environment]::GetFolderPath('CommonApplicationData')
if (!$root) { $root = 'C:\ProgramData' }
$managed = Join-Path $root 'OpenAI\Codex'
if ((Test-Path -LiteralPath $managed) -and (Get-ChildItem -LiteralPath $managed -Force | Select-Object -First 1)) { exit 3 }
$registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey('LocalMachine', 'Registry64')
$policy = $registry.OpenSubKey('SOFTWARE\Policies\OpenAI\Codex')
if ($policy -and $policy.GetValueNames() -contains 'RequirementsPath') { exit 3 }
`, 'utf16le').toString('base64');

function windowsInspector(script: string, paths: string[]) {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isWindowsLocalPath(systemRoot)) throw new CodexToolPolicyError('the Windows system directory could not be verified');
  const system = win32.join(systemRoot, 'System32');
  const powershell = win32.join(system, 'WindowsPowerShell', 'v1.0');
  return {
    file: win32.join(powershell, 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', script],
    options: {
      cwd: system, windowsHide: true, timeout: 8_000,
      env: { SystemRoot: systemRoot, PATH: system, PSModulePath: win32.join(powershell, 'Modules'), CEZ_CODEX_STATE_PATHS: JSON.stringify(paths) },
    },
  };
}

export function verifyWindowsRestrictedState(paths: string[]): void {
  if (!paths.every(isWindowsLocalPath)) throw new CodexToolPolicyError('the isolated Windows state path could not be verified');
  try {
    const { file, args, options } = windowsInspector(INSPECT_STATE, paths);
    execFileSync(file, args, { ...options, stdio: 'ignore' });
  } catch (err) {
    throw new CodexToolPolicyError((err as { status?: number }).status === 3
      ? 'system Codex policies cannot be isolated' : 'the isolated Windows state ACL or system policy could not be verified');
  }
}

export function writeWindowsRestrictedConfig(path: string, text: string): void {
  const before = fileInfo(path);
  if (before && (!before.isFile() || before.nlink !== 1n)) throw new CodexToolPolicyError('invalid isolated Windows config file');
  const fd = openSync(path, before ? 'r+' : 'wx', 0o600);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const current = lstatSync(path, { bigint: true });
    if ((before && !sameWindowsFile(before, opened)) || !sameWindowsFile(opened, current) || current.nlink !== 1n) {
      throw new CodexToolPolicyError('the isolated Windows config file changed during open');
    }
    ftruncateSync(fd, 0);
    writeFileSync(fd, text);
  } finally { closeSync(fd); }
}

function staticCodexAuth(path: string): boolean {
  // Codex 0.171.0 follows symlinks when refreshing auth but can atomically replace a Windows
  // hardlink. Only the static API key shape can use that fallback without splitting auth state.
  try {
    const auth = JSON.parse(readFileSync(path, 'utf8'));
    return Object.keys(auth).every(key => ['auth_mode', 'OPENAI_API_KEY', 'tokens', 'last_refresh'].includes(key))
      && (auth.auth_mode === undefined || auth.auth_mode === 'apikey')
      && typeof auth.OPENAI_API_KEY === 'string' && !!auth.OPENAI_API_KEY && auth.tokens == null;
  } catch { return false; }
}

export function windowsCredentialLink(source: string, target: string, codexAuth: boolean): void {
  const refuse = () => new CodexToolPolicyError('the Windows credential link could not be verified; refreshable Codex login requires file symlink support');
  const origin = fileInfo(source);
  const existing = fileInfo(target);
  if (!origin && !existing) return;
  if (!origin) throw refuse();
  const canonical = realpathSync.native(source);
  if (!isWindowsLocalPath(canonical) || !statSync(canonical).isFile()) throw refuse();
  if (!existing) {
    try { symlinkSync(canonical, target, 'file'); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        if (!['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(code ?? '') || (codexAuth && !staticCodexAuth(canonical))) throw refuse();
        try { linkSync(canonical, target); } catch (linkError) {
          if ((linkError as NodeJS.ErrnoException).code !== 'EEXIST') throw refuse();
        }
      }
    }
  }
  const linked = lstatSync(target, { bigint: true });
  const current = statSync(source, { bigint: true });
  if (linked.isSymbolicLink()) {
    if (realpathSync.native(target) !== realpathSync.native(source)) throw refuse();
  } else if (!sameWindowsFile(linked, current) || linked.nlink < 2n || (codexAuth && !staticCodexAuth(canonical))) throw refuse();
}
