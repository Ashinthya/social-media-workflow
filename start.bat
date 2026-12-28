@echo off
title Post Once
cd /d "%~dp0"

node -e "const [a,b]=process.versions.node.split(\".\").map(Number);process.exit(a>22||(a===22&&b>=16)?0:1)" 2>nul
if errorlevel 1 (
  echo Node.js 22.16 or newer is needed. Install the LTS version from https://nodejs.org and try again.
  pause
  exit /b 1
)

if not exist node_modules\.package-lock.json (
  echo Installing, this happens only once...
  call npm ci --no-audit --no-fund
  if errorlevel 1 (
    echo The installation failed. Check the internet connection and try again.
    pause
    exit /b 1
  )
)

node src/index.js --open
if errorlevel 1 pause
