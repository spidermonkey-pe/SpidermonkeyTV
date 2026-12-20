@echo off
setlocal EnableExtensions
title SpiderMonkey TV
cd /d "%~dp0data"
set "XUPER_SERVICE_PORT=8915"
set "XUPER_RELAY_PORT=8795"
set "XUPER_FFMPEG=%ProgramFiles%\Xuper TV PC\Tools\FFmpeg\bin\ffmpeg.exe"
if not exist "%XUPER_FFMPEG%" set "XUPER_FFMPEG="
if not defined XUPER_FFMPEG if exist "%~dp0data\resources\app\node_modules\ffmpeg-static\ffmpeg.exe" set "XUPER_FFMPEG=%~dp0data\resources\app\node_modules\ffmpeg-static\ffmpeg.exe"
if not defined XUPER_FFMPEG for /f "delims=" %%F in ('where ffmpeg.exe 2^>nul') do if not defined XUPER_FFMPEG set "XUPER_FFMPEG=%%F"
if defined XUPER_FFMPEG (
  set "XUPER_FFMPEG_PATH=%XUPER_FFMPEG%"
  set "FFMPEG_BIN=%XUPER_FFMPEG%"
  for %%D in ("%XUPER_FFMPEG%") do set "PATH=%%~dpD;%PATH%"
)
if exist "SpiderMonkey TV.exe" (
  start "" "SpiderMonkey TV.exe"
) else (
  start "" "XuperTV 3.1.96.exe"
)
endlocal
exit /b 0
