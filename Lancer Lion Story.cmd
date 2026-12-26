@echo off
chcp 65001 >nul
title Lion Story Live
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Node.js n'est pas encore installé.
  echo   Installez la version LTS depuis https://nodejs.org , puis ouvrez de nouveau ce fichier.
  echo.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installation, une minute environ la première fois...
  call npm install --no-fund --no-audit
  if errorlevel 1 (
    echo.
    echo   L'installation n'a pas marché. Vérifiez la connexion internet et recommencez.
    pause
    exit /b 1
  )
)
call npm start
pause
