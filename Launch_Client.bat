@echo off
setlocal
cd /d "%~dp0"

set "INSTALL_DEPENDENCIES="
if not "%POKEIDLE_MANAGER_SKIP_UPDATE%"=="1" call :update_from_official_repository

where node >nul 2>&1 || (
    echo Node.js is required to run the PokeIdle Field Station.
    echo Install Node.js LTS from https://nodejs.org/.
    pause
    endlocal & exit /b 1
)

node -e "require('electron-updater'); require('node:fs').accessSync(require('electron'))" >nul 2>&1 || set "INSTALL_DEPENDENCIES=1"
if "%INSTALL_DEPENDENCIES%"=="1" (
    echo Installing desktop client dependencies...
    call npm install --no-audit --no-fund
    if errorlevel 1 (
        echo Failed to install Electron dependencies.
        pause
        endlocal & exit /b 1
    )
)

set "ELECTRON_RUN_AS_NODE="
call npm start -- %*
set "exit_code=%ERRORLEVEL%"
if errorlevel 1 pause
endlocal & exit /b %exit_code%

:update_from_official_repository
set "GIT_TERMINAL_PROMPT=0"

where git >nul 2>&1 || exit /b 0
git rev-parse --is-inside-work-tree >nul 2>&1 || exit /b 0
git symbolic-ref --quiet HEAD 2>nul | findstr /x /l /c:"refs/heads/main" >nul || exit /b 0

set "ORIGIN_URL="
for /f "usebackq delims=" %%R in (`git config --get remote.origin.url`) do set "ORIGIN_URL=%%R"
set "ORIGIN_MATCHED="
if /i "%ORIGIN_URL%"=="https://github.com/SoletherPy/PokeIdleFieldStation.git" set "ORIGIN_MATCHED=1"
if /i "%ORIGIN_URL%"=="https://github.com/SoletherPy/PokeIdleFieldStation" set "ORIGIN_MATCHED=1"
if /i "%ORIGIN_URL%"=="https://github.com/SoletherPy/PokeIdleFarmManager.git" set "ORIGIN_MATCHED=1"
if /i "%ORIGIN_URL%"=="https://github.com/SoletherPy/PokeIdleFarmManager" set "ORIGIN_MATCHED=1"
if not defined ORIGIN_MATCHED exit /b 0

for /f "delims=" %%S in ('git status --porcelain') do exit /b 0
git fetch --quiet origin main >nul 2>&1 || exit /b 0
git merge-base --is-ancestor HEAD origin/main >nul 2>&1 || exit /b 0
for /f "delims=" %%F in ('git diff --name-only HEAD origin/main -- package.json package-lock.json') do set "DEPENDENCIES_CHANGED=1"
git diff --quiet HEAD origin/main >nul 2>&1 || (
    echo Updating PokeIdle Field Station...
    git merge --ff-only --quiet origin/main >nul 2>&1 && if defined DEPENDENCIES_CHANGED set "INSTALL_DEPENDENCIES=1"
)
exit /b 0
