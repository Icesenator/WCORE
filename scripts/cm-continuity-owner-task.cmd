@echo off
set CM_INVOKE_AGENT=1
cd /d "%~dp0.."
node "%~dp0cm-continuity-runner.cjs" --tick=1 >> "%~dp0..\.generated\cm-continuity\commands.log" 2>&1
