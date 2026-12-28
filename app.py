# -*- coding: utf-8 -*-
"""Cửa sổ dựng video du học ngay trên máy (không cần GitHub)."""
import json, os, subprocess, sys, threading, time, queue

HERE = os.path.dirname(os.path.abspath(__file__))
VOICES = {'Giọng nam': 'auto:nam', 'Giọng nữ': 'auto:nu'}
MUSIC = {'Nhẹ nhàng': 'nhe_nhang', 'Tươi sáng': 'tuoi_sang', 'Trầm lắng': 'tram_lang', 'Tắt nhạc': 'tat'}


def render(script, voice, music, phone, log):
    """Gọi máy dựng, trả về (thư mục kết quả, thông tin video)."""
    out = os.path.join(HERE, 'video_da_lam', time.strftime('%Y%m%d_%H%M%S'))
    os.makedirs(out, exist_ok=True)
    job = os.path.join(out, 'job.json')
    with open(job, 'w', encoding='utf-8') as f:
        json.dump({'script': script, 'voice': voice, 'nhac': music, 'phone': phone}, f, ensure_ascii=False)
    env = dict(os.environ, PYTHONUTF8='1', PYTHONUNBUFFERED='1')   # tránh lỗi tiếng Việt trên Windows
    p = subprocess.Popen([sys.executable, os.path.join(HERE, 'engine', 'lam_video.py'), job, out],
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                         encoding='utf-8', errors='replace', env=env,
                         creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    for line in p.stdout:
        log(line.rstrip()[:300])
    if p.wait() != 0:
        raise RuntimeError('Dựng video bị lỗi, xem dòng cuối trong khung nhật ký.')
    with open(os.path.join(out, 'info.json'), encoding='utf-8') as f:
        info = json.load(f)
    final = os.path.join(out, info.get('file', 'video.mp4'))
    os.replace(os.path.join(out, 'video.mp4'), final)
    return out, info


def main():
    import tkinter as tk
    from tkinter import ttk, scrolledtext, messagebox
    win = tk.Tk()
    win.title('Làm video du học')
    win.geometry('760x680')
    ttk.Label(win, text='Kịch bản (mỗi ô cách nhau một dòng trống):').pack(anchor='w', padx=10, pady=(10, 2))
    text = scrolledtext.ScrolledText(win, wrap='word', height=20, font=('Segoe UI', 11), undo=True)
    text.pack(fill='both', expand=True, padx=10)
    try:
        with open(os.path.join(HERE, 'KICH_BAN_MAU.txt'), encoding='utf-8') as f:
            text.insert('1.0', f.read())
    except OSError:
        pass
    bar = ttk.Frame(win)
    bar.pack(fill='x', padx=10, pady=8)
    voice = ttk.Combobox(bar, values=list(VOICES), state='readonly', width=12)
    music = ttk.Combobox(bar, values=list(MUSIC), state='readonly', width=12)
    phone = ttk.Entry(bar, width=28)
    voice.current(0)
    music.current(0)
    phone.insert(0, 'Hotline/Zalo: 0912 434 666')
    for w in (voice, music, phone):
        w.pack(side='left', padx=(0, 8))
    button = ttk.Button(bar, text='Tạo video')
    button.pack(side='right')
    box = scrolledtext.ScrolledText(win, height=8, state='disabled')
    box.pack(fill='x', padx=10, pady=(0, 10))
    q = queue.Queue()

    def work(args):
        try:
            q.put(('done', render(*args, lambda s: q.put(('log', s)))[0]))
        except Exception as e:
            q.put(('error', str(e)))

    def start():
        script = text.get('1.0', 'end').strip()
        if not script:
            return messagebox.showwarning('Thiếu kịch bản', 'Bạn chưa dán kịch bản.')
        button.config(state='disabled', text='Đang dựng...')
        args = (script, VOICES[voice.get()], MUSIC[music.get()], phone.get().strip())
        threading.Thread(target=work, args=(args,), daemon=True).start()

    def poll():
        while not q.empty():
            kind, value = q.get()
            if kind == 'log':
                box.config(state='normal')
                box.insert('end', value + '\n')
                box.see('end')
                box.config(state='disabled')
                continue
            button.config(state='normal', text='Tạo video')
            if kind == 'error':
                messagebox.showerror('Lỗi', value)
            else:
                os.startfile(value) if os.name == 'nt' else messagebox.showinfo('Xong', value)
        win.after(200, poll)

    button.config(command=start)
    poll()
    win.mainloop()


if __name__ == '__main__':
    main()
