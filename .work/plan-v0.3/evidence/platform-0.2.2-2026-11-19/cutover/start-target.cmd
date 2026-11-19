@echo off
rem ===========================================================================
rem E2-PREP v2 DRAFT (campaign 29, task-25) -- NOT ACCEPTED, NOT STAGING-TESTED.
rem Target launcher wrapper for DSH 0.2.2-rc.5 on the pinned Node runtime.
rem
rem v2 changes vs v1 (Lead OQ-4):
rem   * starts the TARGET SOURCE CLI directly: pinned node + `--import tsx/esm
rem     apps/cli/src/bin.ts` from the prepared checkout (verified 2026-11-19:
rem     prints 0.2.2-rc.5 under pinned Node 24.22.1);
rem   * `DSH_TARGET_CLI_MODE=built` switches to the built artifact
rem     `apps/cli/lib/bin.js` (the form the P-17 staging launcher and
rem     scripts/verify-dsh-build.mjs use). Default is `source` per OQ-4; the
rem     final version may pin one mode after the staging drill (README OQ-11);
rem   * the old `.dsh\bin\dsh-guard.mjs` / overlay restore is NOT used on the
rem     target path (OQ-4). The old guard stays intact for the rollback path
rem     only: rollback restores the previous dsh.cmd byte-for-byte, and that
rem     launcher calls the guard again;
rem   * refuses to launch if neither the source entry+tsx nor the built entry
rem     is present, and if the checkout HEAD is not the prepared target commit.
rem
rem Contract (per task-21/25, L-03/D-06, plan P-23):
rem   - pinned Node 24.22.1 first on PATH (system Node 26.13.0 must never launch
rem     DSH: scripts/check-runtime.mjs refuses it);
rem   - DSH_CHECKOUT = exact prepared target checkout
rem     (C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5, HEAD 9c2670d3...);
rem   - pnpm via explicit pnpm.mjs (11.28.5, the checkout's packageManager); the
rem     first pnpm on the normal PATH is a broken shim, corepack is absent;
rem   - refuses the working DSH_HOME (= %USERPROFILE%\.dsh) unless the caller
rem     explicitly allows it with DSH_TARGET_ALLOW_WORKING_HOME=1. The cutover
rem     switch sets that flag for the real production launcher; preparation,
rem     dry runs and staging never get near the live profile by accident;
rem   - forwards every argument to the dsh CLI unchanged.
rem
rem Overridable environment:
rem   DSH_TARGET_NODE          absolute path to pinned node.exe
rem   DSH_TARGET_PNPM          absolute path to pnpm.mjs (checkout's 11.28.5)
rem   DSH_CHECKOUT             target checkout (default below)
rem   DSH_TARGET_CLI_MODE      source | built  (default source)
rem   DSH_TARGET_SKIP_HEAD_CHECK=1       skip the HEAD==9c2670d3 guard (staging only)
rem   DSH_TARGET_ALLOW_WORKING_HOME=1    allow %USERPROFILE%\.dsh as DSH_HOME
rem
rem Exit codes: 2 = configuration/refusal (no CLI process started);
rem             otherwise the dsh CLI's own exit code.
rem ===========================================================================
setlocal EnableExtensions EnableDelayedExpansion

rem ---- 0. Constants ---------------------------------------------------------
if not defined DSH_TARGET_NODE set "DSH_TARGET_NODE=C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if not defined DSH_CHECKOUT set "DSH_CHECKOUT=C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5"
if not defined DSH_TARGET_PNPM set "DSH_TARGET_PNPM=%DSH_CHECKOUT%\node_modules\.pnpm\pnpm@11.28.5\node_modules\pnpm\bin\pnpm.mjs"
if not defined DSH_TARGET_CLI_MODE set "DSH_TARGET_CLI_MODE=source"
set "DSH_TARGET_EXPECTED_HEAD=9c2670d3bce5275e0d1610272958121af87787bb"

for %%I in ("%DSH_TARGET_NODE%") do set "DSH_TARGET_NODE_DIR=%%~dpI"
for %%I in ("%DSH_CHECKOUT%") do set "DSH_TARGET_CHECKOUT_ABS=%%~fI"

rem ---- 1. DSH_HOME policy: never silently fall back to the live profile -----
if not defined DSH_HOME set "DSH_HOME=%USERPROFILE%\.dsh"
for %%I in ("%DSH_HOME%") do set "DSH_HOME_ABS=%%~fI"
if /I "%DSH_HOME_ABS%"=="%USERPROFILE%\.dsh" (
  if not "%DSH_TARGET_ALLOW_WORKING_HOME%"=="1" (
    echo start-target: refusing DSH_HOME="%DSH_HOME_ABS%": that is the working profile. 1>&2
    echo start-target: for preparation/staging set an isolated DSH_HOME; for the real 1>&2
    echo start-target: cutover switch the launcher sets DSH_TARGET_ALLOW_WORKING_HOME=1. 1>&2
    exit /b 2
  )
)

rem ---- 2. Preconditions (fail closed, never "start something else") ---------
if not exist "%DSH_TARGET_NODE%" (
  echo start-target: pinned Node not found: %DSH_TARGET_NODE% 1>&2
  exit /b 2
)
if not exist "%DSH_TARGET_CHECKOUT_ABS%\package.json" (
  echo start-target: target checkout not found: %DSH_TARGET_CHECKOUT_ABS% 1>&2
  exit /b 2
)
if not exist "%DSH_TARGET_CHECKOUT_ABS%\node_modules\.modules.yaml" (
  echo start-target: target checkout has no installed dependency tree ^(node_modules\.modules.yaml^). 1>&2
  exit /b 2
)
if /I "%DSH_TARGET_CLI_MODE%"=="source" (
  if not exist "%DSH_TARGET_CHECKOUT_ABS%\apps\cli\src\bin.ts" (
    echo start-target: target source CLI entry missing: apps\cli\src\bin.ts ^(mode=source^). 1>&2
    exit /b 2
  )
  if not exist "%DSH_TARGET_CHECKOUT_ABS%\node_modules\tsx" (
    echo start-target: tsx is not resolvable from the target checkout ^(mode=source^). 1>&2
    echo start-target: run the P-09 install/build for the exact checkout, or set DSH_TARGET_CLI_MODE=built. 1>&2
    exit /b 2
  )
) else (
  if /I "%DSH_TARGET_CLI_MODE%"=="built" (
    if not exist "%DSH_TARGET_CHECKOUT_ABS%\apps\cli\lib\bin.js" (
      echo start-target: target built CLI entry missing: apps\cli\lib\bin.js ^(mode=built^). 1>&2
      exit /b 2
    )
  ) else (
    echo start-target: DSH_TARGET_CLI_MODE must be source or built, got "%DSH_TARGET_CLI_MODE%". 1>&2
    exit /b 2
  )
)
if not "%DSH_TARGET_SKIP_HEAD_CHECK%"=="1" (
  set "DSH_TARGET_HEAD="
  for /f "delims=" %%H in ('git -C "%DSH_TARGET_CHECKOUT_ABS%" rev-parse HEAD 2^>nul') do set "DSH_TARGET_HEAD=%%H"
  if not "!DSH_TARGET_HEAD!"=="%DSH_TARGET_EXPECTED_HEAD%" (
    echo start-target: target checkout HEAD is "!DSH_TARGET_HEAD!", expected %DSH_TARGET_EXPECTED_HEAD% 1>&2
    echo start-target: refusing to launch a checkout that is not the prepared 0.2.2-rc.5 target. 1>&2
    exit /b 2
  )
)

rem ---- 3. Runtime environment: pinned node + explicit pnpm ------------------
set "PATH=%DSH_TARGET_NODE_DIR%;%~dp0;%PATH%"
set "npm_execpath=%DSH_TARGET_PNPM%"
set "npm_node_execpath=%DSH_TARGET_NODE%"

rem ---- 4. Launch the target CLI (guard/overlay bypass is deliberate: OQ-4) --
rem The source mode runs from the checkout root so `--import tsx/esm` and every
rem relative resolution happen inside the prepared tree; the ENTRY path itself is
rem passed ABSOLUTE so the process command line (and the cutover identity check)
rem names the exact target checkout.
if /I "%DSH_TARGET_CLI_MODE%"=="source" (
  pushd "%DSH_TARGET_CHECKOUT_ABS%"
  "%DSH_TARGET_NODE%" --import tsx/esm "%DSH_TARGET_CHECKOUT_ABS%\apps\cli\src\bin.ts" %*
  set "DSH_TARGET_EXIT=%ERRORLEVEL%"
  popd
  exit /b !DSH_TARGET_EXIT!
) else (
  "%DSH_TARGET_NODE%" "%DSH_TARGET_CHECKOUT_ABS%\apps\cli\lib\bin.js" %*
  exit /b %ERRORLEVEL%
)
