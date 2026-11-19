@echo off
rem ===========================================================================
rem E2-PREP DRAFT -- pnpm shim for the target launcher environment.
rem
rem The normal PATH resolves `pnpm` to a broken shim
rem (C:\Reposit\deepseek-harness\deepseek-harness\node_modules\.bin\pnpm.CMD) and
rem corepack is absent (F-02/L-03). start-target.cmd puts its own directory first
rem on PATH and sets npm_execpath, so any child process that spawns `pnpm` by
rem name reaches the explicit pnpm.mjs under the pinned Node instead.
rem
rem This draft is intentionally tiny: no argument rewriting, no version checks
rem here (the launcher already checked the target checkout and Node path).
rem ===========================================================================
setlocal
if not defined DSH_TARGET_NODE set "DSH_TARGET_NODE=C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if not defined DSH_TARGET_PNPM (
  if defined DSH_CHECKOUT (
    set "DSH_TARGET_PNPM=%DSH_CHECKOUT%\node_modules\.pnpm\pnpm@11.28.5\node_modules\pnpm\bin\pnpm.mjs"
  ) else (
    set "DSH_TARGET_PNPM=C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5\node_modules\.pnpm\pnpm@11.28.5\node_modules\pnpm\bin\pnpm.mjs"
  )
)
"%DSH_TARGET_NODE%" "%DSH_TARGET_PNPM%" %*
exit /b %ERRORLEVEL%
