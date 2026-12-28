@echo off
cd /d "%~dp0"
if exist venv\da_cai.txt goto chay
echo Lan dau: dang cai dat, can co mang. Vui long doi...
py -3.12 -m venv venv || goto loi
venv\Scripts\python -m pip install -r requirements.txt || goto loi
venv\Scripts\python -m pip install vieneu==3.8.7 tokenizers==0.22.2 huggingface-hub==1.33.0 --extra-index-url https://download.pytorch.org/whl/cpu || goto loi
echo ok> venv\da_cai.txt
:chay
venv\Scripts\python app.py || goto loi
exit /b 0
:loi
echo.
echo Co loi. Hay cai Python 3.12 tu python.org roi chay lai, hoac chup man hinh nay.
pause
