@echo off
cd /d "%~dp0"
if exist venv\da_cai_tatca.txt goto chay
echo Lan dau: dang cai dat, can mang va vai GB dia trong. Vui long doi...
if not exist venv py -3.12 -m venv venv || goto loi
venv\Scripts\python -m pip install -r requirements.txt -r ke_chuyen\requirements.txt || goto loi
venv\Scripts\python -m pip install vieneu==3.8.7 tokenizers==0.22.2 huggingface-hub==1.33.0 --extra-index-url https://download.pytorch.org/whl/cpu || goto loi
venv\Scripts\python -m playwright install chromium || goto loi
venv\Scripts\python -c "import shutil,imageio_ffmpeg as f;shutil.copy(f.get_ffmpeg_exe(),r'venv\Scripts\ffmpeg.exe')" || goto loi
if exist phim_hay goto ph_thuvien
curl -L -o ph.zip https://codeload.github.com/kenhgt247/Phim-hay/zip/refs/heads/main || goto loi
tar -xf ph.zip || goto loi
ren Phim-hay-main phim_hay
del ph.zip
:ph_thuvien
venv\Scripts\python -m pip install -r phim_hay\phim3\requirements.txt || goto loi
echo ok> venv\da_cai_tatca.txt
:chay
start "" http://localhost:8787
node may_nha.mjs || goto loi
exit /b 0
:loi
echo.
echo Co loi. Can co Python 3.12 va Node.js 22. Hay chup man hinh nay gui lai.
pause
