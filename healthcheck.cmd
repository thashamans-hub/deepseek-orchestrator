@echo off
REM Mr Mega Mind AI - healthcheck / self-heal
REM Starts Ollama and the app if either is down, then prints health.
set "OLLAMA_MODELS=E:\ollama"
set "PATH=C:\Users\Genc\tools\node;%PATH%"

curl -s -m 3 http://127.0.0.1:11434/api/tags >nul 2>&1
if errorlevel 1 (
  echo starting Ollama...
  start "" /min ollama serve
  timeout /t 8 /nobreak >nul
)

curl -s -m 3 http://127.0.0.1:8787/api/health >nul 2>&1
if errorlevel 1 (
  echo starting Mr Mega Mind AI...
  cd /d "E:\apps\deepseek-claude"
  start "" /min node server.mjs
  timeout /t 6 /nobreak >nul
)

echo.
echo Health:
curl -s -m 5 http://127.0.0.1:8787/api/health
echo.
echo Dashboard: http://127.0.0.1:8787/
