"""
CadenceOSC — Lightweight Ableton Live 12 Control Surface Remote Script.
Exposes transport play/stop/loop, Session clip/scene launching, clip automation
envelopes, and Live Browser preset/VST loading over localhost UDP (11000/11001).
"""

import socket
import struct
import Live
from _Framework.ControlSurface import ControlSurface


def _pad4(data):
    rem = len(data) % 4
    return data if rem == 0 else data + b"\x00" * (4 - rem)


def _encode_osc(address, args):
    out = [_pad4(address.encode("utf-8") + b"\x00")]
    tags = ","
    payloads = []
    for a in args:
        if isinstance(a, bool):
            tags += "i"
            payloads.append(struct.pack(">i", 1 if a else 0))
        elif isinstance(a, int):
            tags += "i"
            payloads.append(struct.pack(">i", a))
        elif isinstance(a, float):
            tags += "f"
            payloads.append(struct.pack(">f", a))
        else:
            tags += "s"
            payloads.append(_pad4(str(a).encode("utf-8") + b"\x00"))
    out.append(_pad4(tags.encode("utf-8") + b"\x00"))
    out.extend(payloads)
    return b"".join(out)


def _read_str(buf, off):
    end = buf.find(b"\x00", off)
    if end < 0:
        raise ValueError("Unterminated OSC string")
    s = buf[off:end].decode("utf-8", errors="replace")
    next_off = ((end - off + 1 + 3) & ~3) + off
    return s, next_off


def _decode_osc(buf):
    addr, off = _read_str(buf, 0)
    if off >= len(buf):
        return addr, []
    tags, off = _read_str(buf, off)
    if tags.startswith(","):
        tags = tags[1:]
    args = []
    for ch in tags:
        if ch == "i":
            args.append(struct.unpack(">i", buf[off:off + 4])[0])
            off += 4
        elif ch == "f":
            args.append(struct.unpack(">f", buf[off:off + 4])[0])
            off += 4
        elif ch == "s":
            s, off = _read_str(buf, off)
            args.append(s)
        elif ch == "T":
            args.append(True)
        elif ch == "F":
            args.append(False)
    return addr, args


class CadenceOSC(ControlSurface):
    def __init__(self, c_instance):
        super(CadenceOSC, self).__init__(c_instance)
        self.recv_port = 11000
        self.send_port = 11001
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setblocking(False)
        self.sock.bind(("127.0.0.1", self.recv_port))
        self.schedule_message(1, self._poll_udp)
        self.log_message("[CadenceOSC] Listening on 127.0.0.1:%d" % self.recv_port)

    def disconnect(self):
        try:
            self.sock.close()
        except Exception:
            pass
        super(CadenceOSC, self).disconnect()

    def _reply(self, addr, args):
        try:
            self.sock.sendto(_encode_osc(addr, args), ("127.0.0.1", self.send_port))
        except Exception:
            pass

    def _poll_udp(self):
        try:
            while True:
                data, _ = self.sock.recvfrom(65535)
                addr, args = _decode_osc(data)
                self._dispatch(addr, args)
        except BlockingIOError:
            pass
        except Exception as exc:
            self.log_message("[CadenceOSC] Error: %s" % str(exc))
        self.schedule_message(1, self._poll_udp)

    def _browser_roots(self, category):
        browser = self.application().browser
        cat = (category or "all").strip().lower()
        mapping = {
            "plugins": [browser.plugins],
            "drums": [browser.drums],
            "instruments": [browser.instruments],
            "audio_effects": [browser.audio_effects],
            "midi_effects": [browser.midi_effects],
            "samples": [browser.samples],
            "user_library": [browser.user_library],
            "packs": [browser.packs],
        }
        if cat in mapping:
            return mapping[cat]
        return [
            browser.drums,
            browser.instruments,
            browser.plugins,
            browser.audio_effects,
            browser.midi_effects,
            browser.samples,
            browser.user_library,
            browser.packs,
        ]

    def _search_browser(self, item, needle, depth=0, max_depth=6):
        if depth > max_depth or item is None:
            return None
        name = (getattr(item, "name", "") or "").lower()
        if getattr(item, "is_loadable", False) and needle in name:
            return item
        for child in getattr(item, "children", []):
            found = self._search_browser(child, needle, depth + 1, max_depth)
            if found is not None:
                return found
        return None

    def _collect_browser(self, item, needle, results, limit, depth=0, max_depth=5):
        if len(results) >= limit or depth > max_depth or item is None:
            return
        name = getattr(item, "name", "") or ""
        if getattr(item, "is_loadable", False):
            if not needle or needle in name.lower():
                results.append(name)
                if len(results) >= limit:
                    return
        for child in getattr(item, "children", []):
            self._collect_browser(child, needle, results, limit, depth + 1, max_depth)
            if len(results) >= limit:
                return

    def _resolve_device(self, track, ref):
        devs = list(getattr(track, "devices", []))
        if isinstance(ref, int) or (isinstance(ref, str) and ref.strip().isdigit()):
            idx = int(ref)
            return devs[idx] if 0 <= idx < len(devs) else None
        needle = str(ref or "").strip().lower()
        for d in devs:
            if (getattr(d, "name", "") or "").lower() == needle:
                return d
        for d in devs:
            if needle in (getattr(d, "name", "") or "").lower():
                return d
        return None

    def _resolve_param(self, device, ref):
        params = list(getattr(device, "parameters", []))
        if isinstance(ref, int) or (isinstance(ref, str) and ref.strip().isdigit()):
            idx = int(ref)
            return params[idx] if 0 <= idx < len(params) else None
        needle = str(ref or "").strip().lower()
        for p in params:
            if (getattr(p, "name", "") or "").lower() == needle:
                return p
        for p in params:
            if needle in (getattr(p, "name", "") or "").lower():
                return p
        return None

    def _write_clip_envelope(self, clip, param, pts):
        env = clip.automation_envelope(param)
        if env is None:
            if hasattr(clip, "create_automation_envelope"):
                env = clip.create_automation_envelope(param)
            else:
                env = clip.create_envelope(param)
        pairs = []
        for idx in range(0, len(pts) - 1, 2):
            t_beat = max(0.0, float(pts[idx]))
            val = max(param.min, min(param.max, float(pts[idx + 1])))
            pairs.append((t_beat, val))
        if not pairs:
            return 0
        pairs.sort(key=lambda x: x[0])
        written = 0
        for i, (t0, v0) in enumerate(pairs):
            if i + 1 < len(pairs):
                t1, v1 = pairs[i + 1]
                span = t1 - t0
                if span > 0.125 and abs(v1 - v0) > 1e-6:
                    steps = min(16, max(2, int(round(span * 4))))
                    step_dur = span / float(steps)
                    for k in range(steps):
                        frac = float(k) / float(steps)
                        env.insert_step(t0 + k * step_dur, step_dur, v0 + (v1 - v0) * frac)
                        written += 1
                    continue
            step_dur = max(0.0625, (pairs[i + 1][0] - t0) if i + 1 < len(pairs) else 0.125)
            env.insert_step(t0, step_dur, v0)
            written += 1
        return written

    def _dispatch(self, addr, args):
        song = self.song()
        if addr == "/live/test":
            self._reply("/live/test", ["ok"])
        elif addr == "/cadence/show_message" and len(args) >= 1:
            msg = str(args[0])[:180]
            try:
                self.show_message(msg)
            except Exception:
                pass
        elif addr == "/live/song/start_playing":
            song.start_playing()
        elif addr == "/live/song/continue_playing":
            song.continue_playing()
        elif addr == "/live/song/stop_playing":
            song.stop_playing()
        elif addr == "/live/song/stop_all_clips":
            song.stop_all_clips()
        elif addr == "/live/song/get/is_playing":
            self._reply("/live/song/get/is_playing", [1 if song.is_playing else 0])
        elif addr == "/live/song/get/tempo":
            self._reply("/live/song/get/tempo", [float(song.tempo)])
        elif addr == "/live/song/set/tempo" and len(args) >= 1:
            song.tempo = max(20.0, min(400.0, float(args[0])))
        elif addr == "/live/song/get/current_song_time":
            self._reply("/live/song/get/current_song_time", [float(song.current_song_time)])
        elif addr == "/live/song/set/current_song_time" and len(args) >= 1:
            song.current_song_time = max(0.0, float(args[0]))
        elif addr == "/live/song/get/loop":
            self._reply("/live/song/get/loop", [1 if song.loop else 0])
        elif addr == "/live/song/set/loop" and len(args) >= 1:
            song.loop = bool(args[0])
        elif addr == "/live/song/set/loop_start" and len(args) >= 1:
            song.loop_start = max(0.0, float(args[0]))
        elif addr == "/live/song/set/loop_length" and len(args) >= 1:
            song.loop_length = max(0.25, float(args[0]))
        elif addr == "/live/clip_slot/fire" and len(args) >= 2:
            ti, ci = int(args[0]), int(args[1])
            if 0 <= ti < len(song.tracks) and 0 <= ci < len(song.tracks[ti].clip_slots):
                song.tracks[ti].clip_slots[ci].fire()
        elif addr == "/live/clip_slot/stop" and len(args) >= 2:
            ti, ci = int(args[0]), int(args[1])
            if 0 <= ti < len(song.tracks) and 0 <= ci < len(song.tracks[ti].clip_slots):
                song.tracks[ti].clip_slots[ci].stop()
        elif addr == "/live/scene/fire" and len(args) >= 1:
            si = int(args[0])
            if 0 <= si < len(song.scenes):
                song.scenes[si].fire()
        elif addr == "/cadence/clip/set_automation" and len(args) >= 6:
            ti, ci, di, pi = int(args[0]), int(args[1]), int(args[2]), int(args[3])
            pts = args[4:]
            track = song.tracks[ti]
            clip = track.clip_slots[ci].clip
            param = track.devices[di].parameters[pi]
            written = self._write_clip_envelope(clip, param, pts)
            self._reply("/cadence/clip/set_automation", [1, written])
        elif addr == "/cadence/arrangement/set_automation" and len(args) >= 6:
            ti, ci = int(args[0]), int(args[1])
            dev_ref, param_ref = args[2], args[3]
            pts = args[4:]
            track = song.tracks[ti]
            arr_clips = list(getattr(track, "arrangement_clips", []))
            if ci < 0 or ci >= len(arr_clips):
                self._reply("/cadence/arrangement/set_automation", [0, 0])
                return
            clip = arr_clips[ci]
            device = self._resolve_device(track, dev_ref)
            param = self._resolve_param(device, param_ref) if device is not None else None
            if param is None:
                self._reply("/cadence/arrangement/set_automation", [0, 0])
                return
            written = self._write_clip_envelope(clip, param, pts)
            self._reply("/cadence/arrangement/set_automation", [1, written])
        elif addr == "/cadence/browser/load" and len(args) >= 2:
            ti = int(args[0])
            needle = str(args[1]).strip().lower()
            category = str(args[2]).strip().lower() if len(args) >= 3 else "all"
            if 0 <= ti < len(song.tracks):
                song.view.selected_track = song.tracks[ti]
            browser = self.application().browser
            match = None
            for r in self._browser_roots(category):
                match = self._search_browser(r, needle)
                if match is not None:
                    break
            if match is not None:
                browser.load_item(match)
                self._reply("/cadence/browser/load", [1, match.name])
            else:
                self._reply("/cadence/browser/load", [0, ""])
        elif addr == "/cadence/browser/list":
            category = str(args[0]).strip().lower() if len(args) >= 1 else "plugins"
            needle = str(args[1]).strip().lower() if len(args) >= 2 else ""
            limit = max(1, min(60, int(args[2]) if len(args) >= 3 else 25))
            results = []
            for r in self._browser_roots(category):
                self._collect_browser(r, needle, results, limit)
                if len(results) >= limit:
                    break
            self._reply("/cadence/browser/list", results)
