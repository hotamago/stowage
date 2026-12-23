"""A private, invisible GNOME Shell with Stowage in it. Touches nothing of the real session."""
import json, os, re, shutil, signal, subprocess, sys, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UUID = "stowage@hotamago.github.io"
NAME = "io.github.hotamago.Stowage"
BUS = """<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" \
"http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><keep_umask/><listen>unix:path={0}/{1}</listen><auth>EXTERNAL</auth>
<servicedir>{0}/{1}-services</servicedir>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/>
</policy></busconfig>"""


# mutter 50 prints this now and then when a window opens, also in sessions without any extension.
MUTTER_NOISE = re.compile(r"meta_window_set_stack_position_no_sync: assertion 'window->stack_position >= 0' failed")


class Failure(Exception):
    pass


class Session:
    def __init__(self, dconf="", daemon=ROOT / "target/release/stowage", size=(1920, 1080), scale=1, installed=True):
        self.dconf, self.daemon, self.installed = dconf, daemon, installed
        self.size, self.scale = size, scale
        self.children = []

    def __enter__(self):
        self.dir = Path(tempfile.mkdtemp(prefix="stowage-test."))
        try:
            self._start()
        except BaseException:
            self.__exit__()
            raise
        return self

    def __exit__(self, *_):
        for child in reversed(self.children):
            if child.poll() is None:
                child.send_signal(signal.SIGCONT)
                child.terminate()
        for child in self.children:
            try:
                child.wait(8)
            except subprocess.TimeoutExpired:
                child.kill()
        subprocess.run(["pkill", "-CONT", "-f", f"^{self.dir}/bin/stowage"], check=False)
        subprocess.run(["pkill", "-f", f"^{self.dir}/bin/stowage"], check=False)
        shutil.rmtree(self.dir, ignore_errors=True)

    def _start(self):
        d = self.dir
        for sub in ("data/gnome-shell/extensions", "config/glib-2.0/settings", "run/bus-services",
                    "run/system-bus-services", "cache", "state", "bin", "apps"):
            (d / sub).mkdir(parents=True)
        (d / "run").chmod(0o700)
        shutil.copytree(ROOT / "extension/dist", d / "data/gnome-shell/extensions" / UUID)
        # Its own path, so that signals never reach a stowage of the real session.
        shutil.copy(self.daemon, d / "bin/stowage")
        if self.installed:
            self.install()
        (d / "config/glib-2.0/settings/keyfile").write_text(
            f"[org/gnome/shell]\nenabled-extensions=['{UUID}']\ndisable-extension-version-validation=true\n"
            f"welcome-dialog-last-shown-version='999'\n\n[org/gnome/desktop/interface]\nenable-hot-corners=false\n"
            f"{self.dconf}\n")
        self.env = {
            "HOME": f"{d}/home", "USER": os.environ.get("USER", "user"), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8",
            "XDG_RUNTIME_DIR": f"{d}/run", "XDG_CONFIG_HOME": f"{d}/config", "XDG_CACHE_HOME": f"{d}/cache",
            "XDG_DATA_HOME": f"{d}/data", "XDG_STATE_HOME": f"{d}/state", "XDG_CURRENT_DESKTOP": "GNOME",
            "XDG_SESSION_TYPE": "wayland", "GSETTINGS_BACKEND": "keyfile", "GSK_RENDERER": "cairo", "NO_AT_BRIDGE": "1",
            "GTK_A11Y": "none", "RUST_LOG": "stowage=debug,stowage_core=debug",
            "DBUS_SESSION_BUS_ADDRESS": f"unix:path={d}/run/bus",
            "DBUS_SYSTEM_BUS_ADDRESS": f"unix:path={d}/run/system-bus",
        }
        (d / "home").mkdir()
        for bus in ("bus", "system-bus"):
            (d / f"{bus}.conf").write_text(BUS.format(d / "run", bus))
            self.spawn(["dbus-daemon", f"--config-file={d}/{bus}.conf", "--nofork"], bus)
            self.wait((d / "run" / bus).exists, "dbus-daemon", 10)
        self.shell = self.spawn(["gnome-shell", "--headless", "--no-x11", "--unsafe-mode", "--virtual-monitor", "{}x{}".format(*self.size),
                                 "--wayland-display", "stowage-test-0"], "shell")
        self.env["WAYLAND_DISPLAY"] = "stowage-test-0"
        self.wait(lambda: self.attempt("!Main.layoutManager._startingUp"), "GNOME Shell to start", 60)
        self.eval("""globalThis.C = imports.gi.Clutter; globalThis.GLib = imports.gi.GLib;
            globalThis.__kb = global.stage.context.get_backend().get_default_seat()
                .create_virtual_device(C.InputDeviceType.KEYBOARD_DEVICE);
            globalThis.__press = keys => { const t = () => GLib.get_monotonic_time();
                keys.forEach(k => __kb.notify_keyval(t(), k, C.KeyState.PRESSED));
                [...keys].reverse().forEach(k => __kb.notify_keyval(t(), k, C.KeyState.RELEASED)); };
            // Keys of a shortcut one after the other: all at once, an input method hands them back out of order
            // and the shell takes Super+C for Super alone.
            globalThis.__combo = keys => [...keys.map(k => [k, 1]), ...[...keys].reverse().map(k => [k, 0])]
                .forEach(([k, down], i) => GLib.timeout_add(0, i * 8, () => {
                    __kb.notify_keyval(GLib.get_monotonic_time(), k, down ? C.KeyState.PRESSED : C.KeyState.RELEASED);
                    return false; }));
            globalThis.__mouse = global.stage.context.get_backend().get_default_seat()
                .create_virtual_device(C.InputDeviceType.POINTER_DEVICE);
            // Away from the corner: from there every move would first cross the top bar.
            __mouse.notify_absolute_motion(GLib.get_monotonic_time(), global.stage.width / 2, global.stage.height / 2);
            Main.overview.hide(); true""")
        if self.scale != 1:
            self.set_scale()
        time.sleep(1.5)

    def set_scale(self):
        """What the display settings do when another scale is chosen."""
        self.eval(f"""(() => {{ const {{Gio}} = imports.gi; const call = (method, args) => Gio.DBus.session.call(
                'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig', 'org.gnome.Mutter.DisplayConfig',
                method, args, null, 0, 5000, null, (bus, result) => {{
                    const reply = bus.call_finish(result);
                    if (method !== 'GetCurrentState')
                        return;
                    const [serial, [[[connector], [[mode]]]]] = reply.recursiveUnpack();
                    call('ApplyMonitorsConfig', new GLib.Variant('(uua(iiduba(ssa{{sv}}))a{{sv}})',
                        [serial, 1, [[0, 0, {self.scale}, 0, true, [[connector, mode, {{}}]]]], {{}}]));
                }});
            call('GetCurrentState', null); }})(); true""")
        self.wait(lambda: self.eval("global.display.get_monitor_scale(0)") == self.scale, "the monitor scale")
        self.eval("__mouse.notify_absolute_motion(GLib.get_monotonic_time(), global.stage.width / 2, global.stage.height / 2); true")

    def install(self):
        (self.dir / "run/bus-services" / f"{NAME}.service").write_text(
            f"[D-BUS Service]\nName={NAME}\nExec={self.dir}/bin/stowage run\n")

    def spawn(self, argv, log, **more):
        with open(self.dir / f"{log}.log", "ab") as out:
            child = subprocess.Popen(argv, env=self.env, stdin=subprocess.DEVNULL, stdout=out, stderr=out, **more)
        self.children.append(child)
        return child

    # ----- shell --------------------------------------------------------------

    def eval(self, script):
        """Run JS in the shell and return its value."""
        out = subprocess.run(
            ["gdbus", "call", "--session", "--timeout", "60", "--dest", "org.gnome.Shell", "--object-path",
             "/org/gnome/Shell", "--method", "org.gnome.Shell.Eval", script], env=self.env, capture_output=True, text=True)
        match = re.fullmatch(r"\((true|false), (['\"])(.*)\2\)\s*", out.stdout, re.S)
        if not match:
            raise Failure(f"no answer from the shell: {(out.stderr or out.stdout)[:400]}")
        text = re.sub(r"\\(.)", lambda m: {"n": "\n", "t": "\t"}.get(m[1], m[1]), match[3])
        if match[1] == "false":
            raise Failure(f"JS: {text[:400]}")
        return json.loads(text) if text else None

    def attempt(self, script):
        try:
            return self.eval(script)
        except (Failure, ValueError):
            return None

    def wait(self, ready, what, seconds=8):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if value := ready():
                return value
            time.sleep(0.05)
        raise Failure(f"timed out: {what}")

    def press(self, *keys):
        """press('Control_L', 'c'): real key events for the focused window."""
        self.eval(f"__{'combo' if len(keys) > 1 else 'press'}([{','.join(f'C.KEY_{k}' for k in keys)}]); true")
        time.sleep(0.12 + 0.016 * (len(keys) - 1))

    def point(self, actor, click=False):
        """Move the pointer to the middle of an actor of the extension."""
        self.eval(f"""(r => {{ const [x, y] = ({actor}).get_transformed_position(), [w, h] = ({actor}).get_transformed_size();
            __mouse.notify_absolute_motion(GLib.get_monotonic_time(), x + w / 2, y + h / 2); }})({self.RUNTIME}); true""")
        time.sleep(.2)
        if click:
            self.eval("[1, 0].forEach(s => __mouse.notify_button(GLib.get_monotonic_time(), C.BUTTON_PRIMARY, s)); true")
            time.sleep(.3)

    def type(self, text):
        self.eval(f"for (const c of {json.dumps(text)}) __press([C.unicode_to_keysym(c.codePointAt(0))]); true")
        time.sleep(0.25)

    # The extension's own objects, for state that is not visible from outside.
    RUNTIME = f"Main.extensionManager.lookup('{UUID}').stateObj.runtime"

    def ext(self, expression):
        return self.eval(f"(r => {expression})({self.RUNTIME})")

    def menu_open(self):
        return self.eval(f"!!Main.panel.statusArea['{UUID}']?.menu.isOpen")

    def open_menu(self):
        self.press("Super_L", "c")
        self.wait(self.menu_open, "the menu opens")
        self.wait(lambda: self.ext("r.view.pager.loaded"), "the list loads")
        time.sleep(0.3)

    def titles(self):
        """What the rows on screen say, top to bottom."""
        return self.ext("""r.view.list.rows.filter(x => x.visible && x.item).sort((a, b) => a.y - b.y)
            .map(x => x.title.clutter_text.text)""")

    def screenshot(self, path):
        self.eval(f"""globalThis.__shot = 0; (() => {{ const {{Gio, Shell}} = imports.gi;
            const out = Gio.File.new_for_path({json.dumps(str(path))}).replace(null, false, 0, null);
            new Shell.Screenshot().screenshot(false, out, (o, r) => {{
                try {{ o.screenshot_finish(r); }} catch (e) {{ logError(e); }} out.close(null); __shot = 1; }}); }})(); true""")
        self.wait(lambda: self.eval("__shot"), "screenshot")

    # ----- apps ---------------------------------------------------------------

    def app(self, name, terminal=False):
        script = ["terminal.js"] if terminal else ["-m", "client.js"]
        child = self.spawn(["gjs", *script[:-1], str(ROOT / "tests/headless" / script[-1]), name, f"{self.dir}/apps"], name)
        self.wait((self.dir / "apps" / f"{name}.txt").exists, f"{name} starts", 20)
        self.focus(name)
        return child

    def focus(self, name):
        self.eval(f"""(() => {{ const w = global.get_window_actors().map(a => a.meta_window).find(w => w.title === '{name}');
            w?.activate(global.get_current_time()); return !!w; }})()""")
        self.wait(lambda: self.eval(f"global.display.focus_window?.title === '{name}'"), f"{name} has the focus")
        time.sleep(0.2)

    def text_of(self, name):
        return (self.dir / "apps" / f"{name}.txt").read_text()

    def copy(self, *parts, quit=False):
        """Let the focused app offer (mime, bytes) pairs."""
        listed = []
        for i, (mime, data) in enumerate(parts):
            (self.dir / "apps" / f"part{i}").write_bytes(data)
            listed.append([mime, f"part{i}"])
        (self.dir / "apps/copy.json").write_text(json.dumps({"parts": listed, "quit": quit}))
        self.press("F5")

    # ----- service ------------------------------------------------------------

    def cli(self, *args, input=None, text=True):
        out = subprocess.run([f"{self.dir}/bin/stowage", *args], env=self.env, capture_output=True, input=input, text=text)
        if out.returncode:
            raise Failure(f"stowage {' '.join(args)}: {out.stderr}")
        return out.stdout

    def history(self, *args):
        """[(id, kind, preview)], newest first."""
        rows = [line.split("\t", 2) for line in self.cli("list", "-n", "100", *args).splitlines()]
        return [(int(i), kind, preview) for i, kind, preview in rows]

    def previews(self, *args):
        return [preview for _, _, preview in self.history(*args)]

    def pid(self):
        out = subprocess.run(["pgrep", "-f", f"^{self.dir}/bin/stowage run"], capture_output=True, text=True).stdout.split()
        return int(out[0]) if out else 0

    def set(self, key, value):
        self.eval(f"""imports.gi.Gio.Settings.sync(); {self.RUNTIME}.settings.gsettings.set_value('{key}',
            imports.gi.GLib.Variant.parse(null, {json.dumps(value)}, null, null)); true""")
        time.sleep(0.3)

    def log(self, name="shell"):
        path = self.dir / f"{name}.log"
        return path.read_text(errors="replace") if path.exists() else ""

    def errors(self):
        """Complaints in the shell log, except about system services this session does not have."""
        return sorted({line[:300] for line in self.log().splitlines()
                       if re.search(r"JS ERROR|CRITICAL|had error|Unhandled promise|\[stowage\]", line, re.I)
                       and "ServiceUnknown" not in line and not MUTTER_NOISE.search(line)})
