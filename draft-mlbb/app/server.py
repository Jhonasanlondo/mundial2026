#!/usr/bin/env python3
"""Draft MLBB - servidor local con receptor AirPlay gratuito integrado.

La interfaz se sirve localmente. El receptor AirPlay usa UxPlay/uxplay-windows,
un componente libre y gratuito que Draft MLBB instala una sola vez con winget
si todavía no está presente, configura con el nombre "Draft MLBB" y arranca
desde la propia aplicación. No requiere AirServer ni clave de activación.
"""
from __future__ import annotations

import base64
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
PORT = int(os.environ.get("DRAFT_MLBB_PORT", "3003"))
MAX_BODY = 12 * 1024 * 1024
RECEIVER_NAME = "Draft MLBB"
WINGET_ID = "leapbtw.uxplay"

receiver_lock = threading.Lock()
receiver_state = {
    "installing": False,
    "message": "Receptor AirPlay gratuito listo para activar.",
    "lastError": "",
}
receiver_process: subprocess.Popen | None = None


def find_tesseract() -> str | None:
    found = shutil.which("tesseract")
    if found:
        return found
    for candidate in [
        Path(r"C:\Program Files\Tesseract-OCR\tesseract.exe"),
        Path(r"C:\Program Files (x86)\Tesseract-OCR\tesseract.exe"),
    ]:
        if candidate.exists():
            return str(candidate)
    return None


TESSERACT = find_tesseract()


def ocr_png(data: bytes) -> str:
    if not TESSERACT:
        return ""
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tmp:
            tmp.write(data)
            tmp_path = tmp.name
        result = subprocess.run(
            [TESSERACT, tmp_path, "stdout", "--psm", "6", "-l", "eng"],
            capture_output=True,
            text=True,
            timeout=12,
            check=False,
        )
        return (result.stdout or "").strip()
    except Exception:
        return ""
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def receiver_candidates() -> list[Path]:
    candidates: list[Path] = []
    # Si en el futuro se empaqueta un receptor portable, tendrá prioridad.
    candidates.extend(ROOT.glob("receiver/**/uxplay-windows.exe"))
    candidates.extend(ROOT.glob("receiver/**/uxplay.exe"))

    roots = []
    for env_name in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "APPDATA"):
        value = os.environ.get(env_name)
        if value:
            roots.append(Path(value))
    roots.extend([Path(r"C:\Program Files"), Path(r"C:\Program Files (x86)")])

    for root in roots:
        candidates.extend(
            [
                root / "uxplay-windows" / "uxplay-windows.exe",
                root / "Programs" / "uxplay-windows" / "uxplay-windows.exe",
                root / "leapbtw" / "uxplay-windows" / "uxplay-windows.exe",
            ]
        )

    found = shutil.which("uxplay-windows") or shutil.which("uxplay")
    if found:
        candidates.append(Path(found))

    unique: list[Path] = []
    seen = set()
    for candidate in candidates:
        key = str(candidate).lower()
        if key not in seen:
            seen.add(key)
            unique.append(candidate)
    return unique


def find_receiver() -> Path | None:
    for candidate in receiver_candidates():
        try:
            if candidate.exists():
                return candidate
        except OSError:
            continue
    return None


def receiver_running() -> bool:
    global receiver_process
    if receiver_process is not None and receiver_process.poll() is None:
        return True
    if os.name != "nt":
        return False
    try:
        out = subprocess.run(
            ["tasklist", "/FO", "CSV", "/NH"],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        ).stdout.lower()
        return "uxplay-windows.exe" in out or '"uxplay.exe"' in out
    except Exception:
        return False


def receiver_status() -> dict:
    exe = find_receiver()
    with receiver_lock:
        state = dict(receiver_state)
    return {
        "ok": True,
        "name": RECEIVER_NAME,
        "free": True,
        "installed": bool(exe),
        "running": receiver_running(),
        "installing": state["installing"],
        "message": state["message"],
        "lastError": state["lastError"],
        "executable": str(exe) if exe else "",
    }


def set_receiver_state(message: str, installing: bool | None = None, error: str = "") -> None:
    with receiver_lock:
        receiver_state["message"] = message
        receiver_state["lastError"] = error
        if installing is not None:
            receiver_state["installing"] = installing



def process_names() -> str:
    if os.name != "nt":
        return ""
    try:
        return subprocess.run(
            ["tasklist", "/FO", "CSV", "/NH"],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        ).stdout.lower()
    except Exception:
        return ""


def airserver_running() -> bool:
    return "airserver" in process_names()


def find_receiver_core(launcher: Path) -> Path | None:
    roots = [launcher.parent]
    if launcher.parent.name.lower() == "bin":
        roots.append(launcher.parent.parent)
    candidates = []
    for root in roots:
        candidates.extend([
            root / "_internal" / "bin" / "uxplay.exe",
            root / "bin" / "uxplay.exe",
            root / "_internal" / "uxplay.exe",
            root / "uxplay.exe",
        ])
        try:
            candidates.extend(root.glob("**/uxplay.exe"))
        except OSError:
            pass
    for candidate in candidates:
        try:
            if candidate.exists() and candidate.name.lower() == "uxplay.exe":
                return candidate
        except OSError:
            continue
    return None


def receiver_log_tail() -> str:
    try:
        lines = (ROOT / "receiver.log").read_text(encoding="utf-8", errors="ignore").strip().splitlines()
        return " | ".join(lines[-4:])[-700:]
    except OSError:
        return ""


def configure_receiver() -> None:
    """Configura el nombre visible en el iPhone sin pedir pasos al usuario."""
    appdata = os.environ.get("APPDATA")
    if not appdata:
        return
    arguments = f'-n "{RECEIVER_NAME}" -nh -s 1920x1080\n'
    for folder in [
        Path(appdata) / "leapbtw" / "uxplay-windows",
        Path(appdata) / "uxplay-windows",
    ]:
        try:
            folder.mkdir(parents=True, exist_ok=True)
            target = folder / "arguments.txt"
            if target.exists():
                current = target.read_text(encoding="utf-8", errors="ignore")
                backup = folder / "arguments.txt.draft-mlbb-backup"
                if current.strip() != arguments.strip() and not backup.exists():
                    backup.write_text(current, encoding="utf-8")
            target.write_text(arguments, encoding="utf-8")
        except OSError:
            continue



def bonjour_installed() -> bool:
    if os.name != "nt":
        return True
    result = subprocess.run(
        ["powershell", "-NoProfile", "-Command",
         "if (Get-Service | Where-Object { $_.Name -like '*Bonjour*' -or $_.DisplayName -like '*Bonjour*' }) { 'si' }"],
        capture_output=True, text=True, timeout=10, check=False,
    )
    return "si" in result.stdout


def ensure_discovery() -> None:
    """UxPlay en Windows se anuncia por Bonjour/mDNS: sin ese servicio el
    iPhone no ve el receptor aunque el proceso esté activo."""
    if os.name != "nt":
        return
    subprocess.run(["sc.exe", "start", "Bonjour Service"],
                   capture_output=True, text=True, timeout=15, check=False)
    # Reglas de firewall (si Windows no deja sin administrador, el botón
    # «Reparar descubrimiento» las crea con permiso elevado).
    launcher = find_receiver()
    ensure_discovery()
    core = find_receiver_core(launcher) if launcher else None
    for program in {str(x) for x in (launcher, core) if x}:
        subprocess.run(
            ["netsh", "advfirewall", "firewall", "add", "rule",
             "name=Draft MLBB AirPlay", "dir=in", "action=allow",
             f"program={program}", "enable=yes", "profile=private,public"],
            capture_output=True, text=True, timeout=5, check=False,
        )
    subprocess.run(
        ["netsh", "advfirewall", "firewall", "add", "rule",
         "name=Draft MLBB mDNS", "dir=in", "action=allow",
         "protocol=UDP", "localport=5353", "enable=yes", "profile=private,public"],
        capture_output=True, text=True, timeout=5, check=False,
    )



def receiver_diagnostics() -> dict:
    info = {"bonjour": "desconocido", "procesos": [], "puertos": [],
            "red": "", "ips": [], "registro": receiver_log_tail()}
    if os.name != "nt":
        return info
    def run(cmd, timeout=10):
        try:
            return subprocess.run(cmd, capture_output=True, text=True,
                                  errors="replace", timeout=timeout, check=False).stdout
        except Exception:
            return ""
    sc = run(["sc.exe", "query", "Bonjour Service"])
    info["bonjour"] = "activo" if "RUNNING" in sc else ("instalado, detenido" if sc.strip() else "no instalado")
    tasks = run(["tasklist", "/FO", "CSV", "/NH"])
    pids = []
    for line in tasks.splitlines():
        low = line.lower()
        if "uxplay" in low or "airserver" in low:
            info["procesos"].append(line.strip())
            parts = [x.strip('"') for x in line.split('","')]
            if len(parts) > 1 and parts[1].isdigit():
                pids.append(parts[1])
    netstat = run(["netstat", "-ano"], timeout=15)
    for line in netstat.splitlines():
        if any(line.rstrip().endswith(" " + pid) for pid in pids):
            info["puertos"].append(line.strip())
    info["red"] = " | ".join(
        x.strip() for x in run(["powershell", "-NoProfile", "-Command",
        "Get-NetConnectionProfile | ForEach-Object { \"$($_.Name): $($_.NetworkCategory)\" }"]).splitlines() if x.strip())
    launcher = find_receiver()
    if launcher:
        try:
            info["archivos"] = sorted(x.name for x in launcher.parent.iterdir())[:40]
        except OSError:
            info["archivos"] = []
    info["eventos"] = [x.strip() for x in run(["powershell", "-NoProfile", "-Command",
        "Get-WinEvent -FilterHashtable @{LogName='Application'; StartTime=(Get-Date).AddHours(-2)} -ErrorAction SilentlyContinue | Where-Object { $_.Message -like '*uxplay*' } | Select-Object -First 3 | ForEach-Object { $_.Message.Split([char]10)[0] }"], timeout=20).splitlines() if x.strip()]
    args = []
    for base in (os.environ.get("ProgramData"), os.environ.get("APPDATA")):
        if not base:
            continue
        for rel in ("uxplay-windows/arguments.txt", "leapbtw/uxplay-windows/arguments.txt"):
            f = Path(base) / rel
            if f.exists():
                args.append(f"{f}: {f.read_text(encoding='utf-8', errors='ignore').strip()}")
    info["argumentos"] = args
    info["ips"] = [x.strip() for x in run(["powershell", "-NoProfile", "-Command",
        "(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254*' }).IPAddress"]).splitlines() if x.strip()]
    return info

def repair_discovery() -> dict:
    """Reinstala/arranca Bonjour y crea reglas de firewall con permiso de
    administrador (Windows mostrará una ventana de confirmación), luego
    reinicia el receptor para que se anuncie de nuevo."""
    if os.name != "nt":
        return start_receiver()
    stop_receiver()
    launcher = find_receiver()
    core = find_receiver_core(launcher) if launcher else None
    programs = [str(x) for x in (launcher, core) if x]
    downgrade = [] if core else [
        # La versión 2.0 (Qt6) no arranca en este PC: bajar a la 1.72.1-3 estable
        "winget uninstall --id leapbtw.uxplay --exact --silent --accept-source-agreements",
        "$inst = Join-Path $env:TEMP 'uxplay-windows-installer-v1.72.1-3.exe'",
        "Invoke-WebRequest 'https://github.com/leapbtw/uxplay-windows/releases/download/1.72.1-3/uxplay-windows-installer-v1.72.1-3.exe' -OutFile $inst",
        "if ((Get-FileHash $inst -Algorithm SHA256).Hash -eq 'CB45DE36D960B27D60DFE16A2A45489BD287D4335D37967F109D8CC4B5372986') { Start-Process $inst -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART' -Wait }",
    ]
    lines = downgrade + [
        "Get-NetConnectionProfile | ForEach-Object { Set-NetConnectionProfile -InterfaceAlias $_.InterfaceAlias -NetworkCategory Private -ErrorAction SilentlyContinue }",
        "winget install --id Apple.Bonjour --exact --silent --accept-package-agreements --accept-source-agreements",
        "Get-Service | Where-Object { $_.Name -like '*Bonjour*' -or $_.DisplayName -like '*Bonjour*' } | Restart-Service -Force -ErrorAction SilentlyContinue",
    ]
    for program in programs:
        lines.append(
            "New-NetFirewallRule -DisplayName 'Draft MLBB AirPlay' -Direction Inbound "
            f"-Action Allow -Program '{program}' -Profile Private,Public -ErrorAction SilentlyContinue"
        )
    lines.append(
        "New-NetFirewallRule -DisplayName 'Draft MLBB mDNS' -Direction Inbound "
        "-Action Allow -Protocol UDP -LocalPort 5353 -Profile Private,Public -ErrorAction SilentlyContinue"
    )
    script = Path(tempfile.gettempdir()) / "draft-mlbb-repair.ps1"
    script.write_text("\r\n".join(lines) + "\r\n", encoding="utf-8")
    set_receiver_state(
        "Reparando descubrimiento: acepta la ventana de permiso de Windows si aparece…",
        installing=True,
    )
    subprocess.run(
        ["powershell", "-NoProfile", "-Command",
         f"Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','{script}'"],
        capture_output=True, text=True, timeout=900, check=False,
    )
    if not bonjour_installed():
        raise RuntimeError(
            "Bonjour no quedó instalado. Acepta la ventana de permiso de Windows y pulsa otra vez «Reparar descubrimiento»."
        )
    return start_receiver()

def start_receiver() -> dict:
    global receiver_process
    launcher = find_receiver()
    if not launcher:
        raise RuntimeError("El receptor gratuito todavía no está instalado.")
    configure_receiver()
    if receiver_running():
        set_receiver_state(
            f"Receptor activo. En el iPhone elige «{RECEIVER_NAME}» en Duplicar pantalla.",
            installing=False,
        )
        return receiver_status()
    if airserver_running():
        raise RuntimeError(
            "AirServer sigue abierto. Pulsa «Cerrar AirServer e iniciar» y Draft MLBB lo cerrará por ti."
        )

    core = find_receiver_core(launcher)
    if core:
        command = [str(core), "-n", RECEIVER_NAME, "-nh", "-s", "1920x1080"]
        cwd = core.parent
    else:
        command = [str(launcher)]
        cwd = launcher.parent

    env = os.environ.copy()
    env["PATH"] = str(cwd) + os.pathsep + env.get("PATH", "")
    for plugin_dir in [
        cwd.parent / "lib" / "gstreamer-1.0",
        cwd / "lib" / "gstreamer-1.0",
        launcher.parent / "_internal" / "lib" / "gstreamer-1.0",
    ]:
        if plugin_dir.exists():
            env["GST_PLUGIN_PATH"] = str(plugin_dir)
            break

    if not core and os.name == "nt":
        os.startfile(str(launcher))  # type: ignore[attr-defined]
        receiver_process = None
        deadline = time.time() + 12
        while time.time() < deadline:
            if receiver_running():
                set_receiver_state(
                    f"Receptor activo. En el iPhone elige «{RECEIVER_NAME}» en Duplicar pantalla.",
                    installing=False,
                )
                return receiver_status()
            time.sleep(0.5)
        raise RuntimeError("uxplay-windows no arrancó. Revisa el icono de bandeja junto al reloj y pulsa «Diagnóstico».")
    log_path = ROOT / "receiver.log"
    with open(log_path, "ab", buffering=0) as log_file:
        log_file.write(("\n--- Draft MLBB receiver start ---\n" + " ".join(command) + "\n").encode())
        kwargs = {
            "cwd": str(cwd),
            "env": env,
            "stdout": log_file,
            "stderr": subprocess.STDOUT,
            "stdin": subprocess.DEVNULL,
        }
        if os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        receiver_process = subprocess.Popen(command, **kwargs)

    # uxplay-windows puede tardar unos segundos en levantar uxplay.exe.
    deadline = time.time() + 10
    while time.time() < deadline:
        if receiver_running():
            set_receiver_state(
                f"Receptor activo. En el iPhone elige «{RECEIVER_NAME}» en Duplicar pantalla.",
                installing=False,
            )
            return receiver_status()
        if receiver_process.poll() is not None:
            # El lanzador puede delegar en otro proceso; dale margen antes de fallar.
            time.sleep(1)
            if receiver_running():
                break
            if time.time() > deadline - 6:
                break
        time.sleep(0.5)

    if receiver_running():
        set_receiver_state(
            f"Receptor activo. En el iPhone elige «{RECEIVER_NAME}» en Duplicar pantalla.",
            installing=False,
        )
        return receiver_status()

    code = receiver_process.poll() if receiver_process else None
    tail = receiver_log_tail()
    detail = f" Código {code}." if code is not None else ""
    if tail:
        detail += f" Registro: {tail}"
    raise RuntimeError(
        "El receptor se cerró al arrancar. Cierra AirServer si está abierto, permite uxplay-windows en el firewall de red privada y vuelve a intentarlo."
        + detail
    )


def close_airserver_and_start() -> dict:
    if os.name == "nt":
        for image in ("AirServer.exe", "AirServerWindowsDesktopEdition.exe"):
            subprocess.run(
                ["taskkill", "/IM", image, "/T", "/F"],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
        deadline = time.time() + 8
        while airserver_running() and time.time() < deadline:
            time.sleep(0.5)
        if airserver_running():
            raise RuntimeError("Windows no permitió cerrar AirServer. Ciérralo desde el Administrador de tareas y vuelve a intentarlo.")
    return start_receiver()

def install_and_start_receiver() -> None:
    try:
        if find_receiver():
            start_receiver()
            return
        winget = shutil.which("winget")
        if not winget:
            raise RuntimeError(
                "No se encontró winget en este Windows. Instala «Instalador de aplicación» desde Microsoft Store y vuelve a intentarlo."
            )
        set_receiver_state(
            "Instalando el receptor AirPlay gratuito integrado… Puede tardar unos minutos y Windows puede pedir permiso.",
            installing=True,
        )
        command = [
            winget,
            "install",
            "--id",
            WINGET_ID,
            "--exact",
            "--accept-package-agreements",
            "--accept-source-agreements",
        ]
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            errors="replace",
            timeout=900,
            check=False,
        )
        if not find_receiver():
            tail = "\n".join((result.stdout + "\n" + result.stderr).strip().splitlines()[-8:])
            raise RuntimeError(
                "Windows no terminó de instalar el receptor gratuito. "
                + (tail or f"Código de salida {result.returncode}.")
            )
        start_receiver()
    except Exception as exc:
        set_receiver_state(
            "No se pudo activar el receptor gratuito.",
            installing=False,
            error=str(exc),
        )


def activate_receiver() -> dict:
    with receiver_lock:
        if receiver_state["installing"]:
            return receiver_status()
        receiver_state["installing"] = True
        receiver_state["message"] = "Preparando receptor AirPlay gratuito…"
        receiver_state["lastError"] = ""
    thread = threading.Thread(target=install_and_start_receiver, daemon=True)
    thread.start()
    return receiver_status()


def stop_receiver() -> dict:
    global receiver_process
    if receiver_process is not None and receiver_process.poll() is None:
        receiver_process.terminate()
        try:
            receiver_process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            receiver_process.kill()
    receiver_process = None
    if os.name == "nt" and receiver_running():
        for image in ("uxplay-windows.exe", "uxplay.exe", "uxplay-bluetooth-beacon.exe"):
            subprocess.run(
                ["taskkill", "/IM", image, "/T", "/F"],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
    set_receiver_state("Receptor AirPlay detenido.", installing=False)
    return receiver_status()



def capture_receiver_frame() -> bytes:
    """Captura la ventana del receptor con PrintWindow: funciona aunque esté
    tapada por el navegador, así no hacen falta dos pantallas visibles."""
    if os.name != "nt":
        raise RuntimeError("La captura automática solo funciona en Windows.")
    import ctypes
    from ctypes import wintypes
    user32 = ctypes.windll.user32
    gdi32 = ctypes.windll.gdi32
    hwnd = user32.FindWindowW(None, "Direct3D11 renderer")
    if not hwnd:
        found = []
        @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def enum_proc(h, _):
            buf = ctypes.create_unicode_buffer(256)
            user32.GetWindowTextW(h, buf, 256)
            if "renderer" in buf.value.lower() or "uxplay" in buf.value.lower():
                found.append(h)
            return True
        user32.EnumWindows(enum_proc, 0)
        hwnd = found[0] if found else None
    if not hwnd:
        raise RuntimeError("No se encontró la ventana del receptor. Conecta el iPhone primero.")
    rect = wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    width, height = rect.right - rect.left, rect.bottom - rect.top
    if width < 50 or height < 50:
        raise RuntimeError("La ventana del receptor está minimizada o es demasiado pequeña.")
    hwnd_dc = user32.GetWindowDC(hwnd)
    mem_dc = gdi32.CreateCompatibleDC(hwnd_dc)
    bitmap = gdi32.CreateCompatibleBitmap(hwnd_dc, width, height)
    gdi32.SelectObject(mem_dc, bitmap)
    ok = user32.PrintWindow(hwnd, mem_dc, 2)  # PW_RENDERFULLCONTENT
    if not ok:
        ok = user32.PrintWindow(hwnd, mem_dc, 0)
    class BITMAPINFOHEADER(ctypes.Structure):
        _fields_ = [("biSize", wintypes.DWORD), ("biWidth", wintypes.LONG),
                    ("biHeight", wintypes.LONG), ("biPlanes", wintypes.WORD),
                    ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
                    ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", wintypes.LONG),
                    ("biYPelsPerMeter", wintypes.LONG), ("biClrUsed", wintypes.DWORD),
                    ("biClrImportant", wintypes.DWORD)]
    header = BITMAPINFOHEADER()
    header.biSize = ctypes.sizeof(BITMAPINFOHEADER)
    header.biWidth = width
    header.biHeight = -height
    header.biPlanes = 1
    header.biBitCount = 32
    buffer = ctypes.create_string_buffer(width * height * 4)
    gdi32.GetDIBits(mem_dc, bitmap, 0, height, buffer, ctypes.byref(header), 0)
    gdi32.DeleteObject(bitmap)
    gdi32.DeleteDC(mem_dc)
    user32.ReleaseDC(hwnd, hwnd_dc)
    if not ok:
        raise RuntimeError("Windows no permitió capturar la ventana del receptor.")
    raw = buffer.raw
    # Reducir a la mitad: 4 veces menos datos, captura mucho más fluida
    if width > 1200:
        from array import array
        pixels = array("I")
        pixels.frombytes(raw)
        out_w, out_h = width // 2, height // 2
        rows = [pixels[y * 2 * width:(y * 2 + 1) * width:2] for y in range(out_h)]
        raw = b"".join(r.tobytes() for r in rows)
        header.biWidth, header.biHeight = out_w, -out_h
    file_size = 14 + ctypes.sizeof(BITMAPINFOHEADER) + len(raw)
    bmp_header = b"BM" + file_size.to_bytes(4, "little") + b"\0\0\0\0" + (14 + ctypes.sizeof(BITMAPINFOHEADER)).to_bytes(4, "little")
    return bmp_header + bytes(header) + raw

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC), **kwargs)

    def log_message(self, fmt, *args):
        print(f"[{self.log_date_time_string()}] {fmt % args}")

    def send_json(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/api/health":
            version = ""
            if TESSERACT:
                try:
                    out = subprocess.run(
                        [TESSERACT, "--version"], capture_output=True, text=True, timeout=5
                    )
                    version = (out.stdout or out.stderr or "").splitlines()[0]
                except Exception:
                    version = "detectado"
            self.send_json(
                {
                    "ok": True,
                    "tesseract": bool(TESSERACT),
                    "tesseractVersion": version,
                    "receiver": receiver_status(),
                }
            )
            return
        if self.path == "/api/receiver/status":
            self.send_json(receiver_status())
            return
        if self.path == "/api/receiver/diagnostics":
            self.send_json(receiver_diagnostics())
            return
        if self.path == "/api/frame":
            try:
                body = capture_receiver_frame()
                self.send_response(200)
                self.send_header("Content-Type", "image/bmp")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
            except Exception as exc:
                self.send_json({"error": str(exc)}, 500)
            return
        if self.path == "/":
            self.path = "/index.html"
        super().do_GET()

    def do_POST(self):
        if self.path == "/api/receiver/activate":
            self.send_json(activate_receiver())
            return
        if self.path == "/api/receiver/close-airserver-and-start":
            try:
                self.send_json(close_airserver_and_start())
            except Exception as exc:
                set_receiver_state("No se pudo activar el receptor gratuito.", installing=False, error=str(exc))
                self.send_json(receiver_status(), 500)
            return
        if self.path == "/api/receiver/repair-discovery":
            try:
                self.send_json(repair_discovery())
            except Exception as exc:
                set_receiver_state("No se pudo reparar el descubrimiento.", installing=False, error=str(exc))
                self.send_json(receiver_status(), 500)
            return
        if self.path == "/api/receiver/diagnostics":
            self.send_json(receiver_diagnostics())
            return
        if self.path == "/api/receiver/stop":
            try:
                self.send_json(stop_receiver())
            except Exception as exc:
                self.send_json({"error": str(exc)}, 500)
            return
        if self.path != "/api/ocr":
            self.send_json({"error": "Ruta no encontrada"}, 404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            self.send_json({"error": "Tamaño de solicitud no válido"}, 413)
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            images = payload.get("images", {})
            if not isinstance(images, dict) or len(images) > 24:
                raise ValueError("Formato no válido")
            results = {}
            for key, data_url in images.items():
                if not isinstance(key, str) or not isinstance(data_url, str):
                    continue
                if "," not in data_url:
                    continue
                raw = base64.b64decode(data_url.split(",", 1)[1], validate=False)
                results[key] = "" if len(raw) > 2 * 1024 * 1024 else ocr_png(raw)
            self.send_json({"ok": True, "tesseract": bool(TESSERACT), "results": results})
        except Exception as exc:
            self.send_json({"error": f"No se pudo procesar OCR: {exc}"}, 400)


if __name__ == "__main__":
    server = None
    for port in (PORT, PORT + 1, PORT + 2):
        try:
            server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
            break
        except OSError:
            print(f"Puerto {port} ocupado por una copia anterior; probando {port + 1}…")
    if server is None:
        raise SystemExit("No hay puerto libre para Draft MLBB.")
    print(f"Draft MLBB listo en http://localhost:{server.server_address[1]}")
    print("Receptor AirPlay: gratuito e integrado (UxPlay), sin clave de activación.")
    print("Tesseract:", TESSERACT or "no encontrado (la corrección manual seguirá funcionando)")
    print("Pulsa Ctrl+C para detener.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor detenido.")
