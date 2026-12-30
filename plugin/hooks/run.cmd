@echo off
setlocal
if not defined AGP_NODE set "AGP_NODE=%ProgramFiles%\nodejs\node.exe"
if not exist "%AGP_NODE%" set "AGP_NODE=node"
"%AGP_NODE%" "%~dp0%~1"
exit /b %ERRORLEVEL%
