@echo off
rem Install LUNA MCP in ChatGPT on Windows (beta). Runs the PowerShell installer beside this file;
rem -ExecutionPolicy Bypass applies to this run only, so nothing needs signing.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-chatgpt-windows.ps1"
