@echo off
REM One-click start: Mr Mega Mind AI – bring Ollama up (models on E:), then the app.
set "OLLAMA_MODELS=E:\ollama"
set "PATH=C:\Users\Genc\tools\node;%PATH%"

tasklist /FI "IMAGENAME eq ollama.exe" 2>nul | find /I "ollama.exe" >nul
if errorlevel 1 (
  echo starting ollama...
  start "" /min ollama serve
  timeout /t 3 /nobreak >nul
)

cd /d "E:\apps\deepseek-claude"
start "" http://127.0.0.1:8787
node server.mjs
