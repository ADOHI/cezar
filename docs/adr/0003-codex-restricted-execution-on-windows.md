# Codex restricted execution on Windows

- **Status:** Implemented
- **Relates to:** open-mercato/cezar#2368 (upstream), #2330

## Context

A restricted Codex step (a read-only grant, or a Codex manager) previously refused on Windows at
`codex-app-server-runner.ts` (`restricted execution is unavailable on this platform`).

What actually enforces the policy on macOS/Linux is **not an OS sandbox around commands**:

1. **No native execution.** The isolated `CODEX_HOME` turns `shell_tool` and every other native
   feature off, every thread starts with `environments: []`, and the preflight proves it from
   Codex's own answers (`initialize`, `config/read` + layers, `configRequirements`,
   `experimentalFeature/list`, hooks/MCP lists, `thread/start` and resume reporting
   `sandbox: readOnly, networkAccess: false`). Anything missing or unknown refuses.
2. **The host broker is the only tool.** `cezar_read` (`CodexReadBroker`) runs in the cezar
   process: path reads are confined to `realpath`ed roots, `git`/`gh` reads are argv-validated
   (`codexBashArgv`), a manager's Bash goes through `managerShellPlan` and `runPipeline`
   (`shell: false`, program resolved by absolute PATH entries only).
3. Codex's own read-only sandbox is defense in depth: with no native tool there is nothing for it
   to wrap.

Points 1 and 2 are platform independent. The POSIX-only parts are home preparation and a few
literal paths (listed in the #2368 analysis comment).

## Decision

Allow `win32` only through the same preflight, with no check removed or loosened. Codex 0.171.0
(the version on the verifying machine) is above the existing `CODEX_VERIFIED_MIN` floor, so the
version gate stays as is.

| POSIX piece | Windows replacement |
| --- | --- |
| platform guard (`darwin`/`linux`) | also `win32`; every other platform still refuses |
| `platformOs: macos\|linux` | require `platformOs: windows` on Windows, as captured from Codex 0.171.0. Windows always checks the live feature list, including at the shared version floor. |
| `${home}/config.toml` layer match | separator- and case-normalised path compare |
| `/etc/codex` managed policy | check the ProgramData known folder's `OpenAI\Codex` directory and `HKLM\SOFTWARE\Policies\OpenAI\Codex\RequirementsPath` in the 64-bit registry view. Layer and requirements checks still refuse anything unverified. |
| `SEALED_PATH` (`/usr/bin:…`) | absolute dirs of the host-resolved `git.exe`, `gh.exe`, `rg.exe`, pinned manager filters and `%SystemRoot%\System32`. Executables must resolve outside the checkout and every additional read root. |
| `/dev/null` (git config) | `NUL` |
| `SHELL=/bin/sh` | not set on Windows (no shell tool exists) |
| `symlinkSync` credential link | use a file symlink where supported. Static API-key `auth.json` and the GitHub CLI's read-only `hosts.yml` may use a same-volume hardlink, re-verified by file identity on every start. Codex 0.171.0 can atomically replace a Windows hardlink during token refresh, so refreshable Codex file login requires a symlink. |
| `O_NOFOLLOW` (config write, file reads) | Windows broker `Read` and manager `--file` share a checked file handle. They reject nonlocal path syntax before resolution, reject reparse points in all path components, compare canonical paths case-sensitively against the authorized roots, and match the `lstat` identity before and after open to `fstat`. The opened file and the isolated config must each have exactly one link. |
| `0o700`/`fchmod` | verify the isolated state ACL by Windows SID, permitting the current user, SYSTEM and Administrators. Reparse points in the isolated state and unverifiable ACLs refuse. |
| child process cwd | start app-server, git, gh, rg, manager filters and Node in an empty, ACL-verified `process-cwd` under the isolated home. The Codex thread receives and verifies the workspace cwd separately. Git receives a broker-inserted `-C`, ripgrep receives an absolute target, and gh receives the explicit repository or a `GH_REPO` from an unambiguous, validated remote. Manager `--file` resolves relative to its workdir. Refuse if the process directory cannot be verified. |
| broker spawning `cez-manager` / filters | Windows never runs a `.cmd`/`.bat` through the broker (cmd.exe re-parses arguments — BatBadBut); `cez-manager` runs as `node <CEZ_BIN> manager …` directly; filters (`jq`, `grep`, `head`…) must resolve to a real `.exe` or the command is refused with a clear message |

Unchanged: the macOS/Linux code paths and their tests, the grant compiler, saved grant meaning
(`BACKWARD_COMPATIBILITY.md`), `CEZ_CODEX_NETWORK=0`.

The [Codex 0.171.0 loader](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/config/src/loader/mod.rs)
defines the machine policy locations. Its [file credential replacement](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/login/src/auth/storage_file.rs)
follows file symlinks. Its hardlink check is Unix-only, so Windows cannot rely on it to keep a refreshable hardlink connected.

For each new hardlink fallback, cezar retains a second name for that file in the ACL-verified
isolated directory. It pins the file identity across an atomic source replacement. Preparation
serializes link creation and repair, and removes stale links through verified Windows handles.
A legacy hardlink remains usable while it points to the current source. If cezar cannot verify
ownership of a stale link, the error names the exact isolated directory to remove before retrying.
A lock left by an interrupted preparation uses the same recovery once other restricted starts
have finished.

The standard Windows DLL search order includes the process's current directory. A name lookup
checks that directory directly without recursing. The isolated directory covers startup. At
runtime, Git processes `-C` and can then enter the worktree root. Before launching Git, including
remote discovery for gh, the broker checks the `-C` target and the nearest root marked by `.git`.
It refuses unreadable directories and entries ending in `.dll`, `.drv`, `.ocx`, `.cpl`, `.ax`,
`.acm`, `.exe` or `.com`, ignoring case. Git discovery stops before the checked root's parent.
[Windows DLL search order](https://learn.microsoft.com/en-us/windows/win32/dlls/dynamic-link-library-search-order)

An inferred `GH_REPO` names the repository. The isolated working directory has no current Git
branch, so `gh pr view`, `gh pr diff` and `gh pr checks` with inferred `GH_REPO` require a PR number
or branch.

## Verification (acceptance for this change)

- Windows-native unit tests (no `skipIf(win32)` on the boundary suites, or Windows twins): refusal
  of chaining (`&&`, `;`, `|` into a non-filter), redirects, `$(…)`/backticks, `cmd /c`,
  `powershell`/`pwsh`, absolute or relative executable paths, `gh.exe`, `%COMSPEC%`, `^` escapes,
  gh writes (`pr merge`, `api -X POST`, `issue comment`), reads outside the roots, symlinked or
  junctioned paths out of the roots.
- Windows-native filesystem tests cover case-sensitive sibling directories, 8.3 aliases where
  enabled, reparse points and nonlocal names. Native process probes check the app-server's and
  manager CLI's actual startup cwd while Git and ripgrep still operate on the workspace.
- Golden captures of `initialize`, `config/read`, feature list, `thread/start` and `thread/resume`
  from Codex 0.171.0 on Windows.
- A live run on Windows: a Codex manager turn answers; a forbidden command is refused by the
  broker; start and resume both keep `readOnly`/`networkAccess: false`.

The golden fixture projects the preflight fields from a native Codex 0.171.0 session
on Windows 11, using a local Responses fixture and synthetic account settings. After building,
run `node --import tsx packages/cezar/src/core/__fixtures__/codex/native-windows-manager.mts`
to exercise the packaged server and the native Codex manager through two turns. Add `--github`
to include an authenticated read of public pull requests.
