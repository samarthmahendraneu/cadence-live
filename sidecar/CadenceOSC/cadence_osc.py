"""
CadenceOSC — Lightweight Ableton Live 12 Control Surface Remote Script.
Exposes transport play/stop/loop, Session clip/scene launching, clip automation
envelopes, and Live Browser preset/VST loading over localhost UDP (11000/11001).
"""

import re
import socket
import struct
import traceback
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
        try:
            self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        except Exception:
            pass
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

    def _inventory_root(self, category):
        browser = self.application().browser
        cat = (category or "plugins").strip().lower()
        mapping = {
            "plugins": browser.plugins,
            "drums": browser.drums,
            "instruments": browser.instruments,
            "audio_effects": browser.audio_effects,
            "midi_effects": browser.midi_effects,
            "samples": browser.samples,
            "user_library": browser.user_library,
            "packs": browser.packs,
        }
        return mapping.get(cat, browser.plugins)

    def _collect_inventory(self, item, results, limit, depth=0, max_depth=5, parent_path="", state=None, max_nodes=8000, skip_audio=True):
        if state is None:
            state = {"visited": 0}
        if len(results) >= limit or depth > max_depth or item is None or state["visited"] >= max_nodes:
            return
        state["visited"] += 1
        name = (getattr(item, "name", "") or "").strip()
        if getattr(item, "is_loadable", False) and name:
            lower = name.lower()
            if not (skip_audio and lower.endswith((".wav", ".aif", ".aiff", ".mp3", ".flac", ".ogg"))):
                entry = "%s|%s" % (name[:80].replace("|", " "), parent_path[:80].replace("|", " "))
                results.append(entry)
                if len(results) >= limit:
                    return
        next_path = (parent_path + "/" + name) if (parent_path and name) else (name or parent_path)
        for child in getattr(item, "children", []):
            self._collect_inventory(child, results, limit, depth + 1, max_depth, next_path, state, max_nodes, skip_audio)
            if len(results) >= limit or state["visited"] >= max_nodes:
                return

    def _browser_roots(self, category):
        browser = self.application().browser
        cat = (category or "all").strip().lower()
        mapping = {
            "plugins": [browser.plugins],
            "drums": [browser.drums, browser.packs],
            "instruments": [browser.instruments, browser.packs],
            "audio_effects": [browser.audio_effects, browser.packs],
            "midi_effects": [browser.midi_effects, browser.packs],
            "samples": [browser.samples],
            "user_library": [browser.user_library],
            "packs": [browser.packs],
        }
        if cat in mapping:
            return mapping[cat]
        return [
            browser.instruments,
            browser.packs,
            browser.drums,
            browser.plugins,
            browser.audio_effects,
            browser.midi_effects,
            browser.user_library,
            browser.samples,
        ]

    def _tokenize(self, text):
        return [t for t in re.split(r"[^a-z0-9]+", (text or "").lower()) if t]

    def _score_browser_item(self, name_lower, path_lower, needle, tokens, category):
        score = 0
        if needle and needle in name_lower:
            score = 100
        elif tokens:
            in_name = [t for t in tokens if t in name_lower]
            if len(in_name) == len(tokens):
                score = 80
            else:
                combined = (path_lower + " " + name_lower).strip()
                in_combined = [t for t in tokens if t in combined]
                if len(in_combined) == len(tokens):
                    score = 60
                elif len(tokens) > 1 and tokens[-1] in name_lower:
                    # Fallback when multi-word preset query (e.g. "Glass Bell") has no exact match:
                    # prefer a real preset matching the primary noun ("bell") + any modifier tokens.
                    score = 25 + 10 * len(in_name)
        if score <= 0:
            return 0
        is_raw_audio = name_lower.endswith((".wav", ".aif", ".aiff", ".mp3", ".flac", ".ogg"))
        if category != "samples":
            if is_raw_audio and category in ("all", "instruments", "plugins", "audio_effects", "midi_effects"):
                score -= 15
            elif not is_raw_audio:
                score += 8
        return score

    def _search_browser_scored(self, roots, needle, category, max_depth=8, max_nodes=18000, exact=False):
        tokens = self._tokenize(needle)
        exact_name = re.sub(r"\.(adg|adv|aupreset|vstpreset)$", "", needle)
        best_item = None
        best_score = 0
        state = {"visited": 0}

        def walk(item, parent_path, depth):
            nonlocal best_item, best_score
            if item is None or depth > max_depth or state["visited"] >= max_nodes or best_score >= 108:
                return
            state["visited"] += 1
            raw_name = getattr(item, "name", "") or ""
            name_lower = raw_name.lower()
            if getattr(item, "is_loadable", False):
                if exact:
                    normalized_name = re.sub(r"\.(adg|adv|aupreset|vstpreset)$", "", name_lower.strip())
                    sc = 108 if normalized_name == exact_name else 0
                else:
                    sc = self._score_browser_item(name_lower, parent_path, needle, tokens, category)
                if sc > best_score:
                    best_score = sc
                    best_item = item
                    if best_score >= 108:
                        return
            next_path = (parent_path + " " + name_lower).strip() if name_lower else parent_path
            for child in getattr(item, "children", []):
                walk(child, next_path, depth + 1)
                if state["visited"] >= max_nodes or best_score >= 108:
                    return

        for root in roots:
            walk(root, "", 0)
            if best_score >= 108:
                break
        return best_item

    def _collect_browser(self, item, needle, results, limit, depth=0, max_depth=8, parent_path="", state=None, max_nodes=18000):
        if state is None:
            state = {"visited": 0}
        if len(results) >= limit or depth > max_depth or item is None or state["visited"] >= max_nodes:
            return
        state["visited"] += 1
        name = getattr(item, "name", "") or ""
        name_lower = name.lower()
        tokens = self._tokenize(needle)
        if getattr(item, "is_loadable", False):
            combined = (parent_path + " " + name_lower).strip()
            if not tokens or all(t in combined for t in tokens):
                results.append(name)
                if len(results) >= limit:
                    return
        next_path = (parent_path + " " + name_lower).strip() if name_lower else parent_path
        for child in getattr(item, "children", []):
            self._collect_browser(child, needle, results, limit, depth + 1, max_depth, next_path, state, max_nodes)
            if len(results) >= limit or state["visited"] >= max_nodes:
                return

    def _write_arrangement_envelope_via_session_bridge(self, track, clip, param, pts):
        """
        Ableton Live 12 only allows Python `create_automation_envelope` on Session View clips.
        For MIDI arrangement clips, copy the clip into a temporary empty Session slot, write
        the automation envelope there, duplicate it back onto the Arrangement at the exact
        start time, and remove the temporary Session clip.
        """
        stage = "read_clip"
        try:
            if not getattr(clip, "is_midi_clip", False):
                raise RuntimeError("Arrangement automation bridge only supports MIDI clips; use Session View or device modulation for Audio clips.")
            empty_slot = None
            for slot in getattr(track, "clip_slots", []):
                if getattr(slot, "clip", None) is None:
                    empty_slot = slot
                    break
            if empty_slot is None:
                raise RuntimeError("No empty Session View clip slot available on track for Arrangement automation bridge.")

            orig_start = float(getattr(clip, "start_time", 0.0))
            length = max(0.25, float(getattr(clip, "length", 4.0)))
            orig_name = str(getattr(clip, "name", "") or "")
            orig_color = getattr(clip, "color", None)
            orig_looping = bool(getattr(clip, "looping", True))
            orig_loop_start = float(getattr(clip, "loop_start", 0.0))
            orig_loop_end = float(getattr(clip, "loop_end", length))
            notes = list(clip.get_notes_extended(0, 128, 0.0, float(length)))

            stage = "create_tmp"
            empty_slot.create_clip(float(length))
            try:
                tmp_clip = empty_slot.clip
                if tmp_clip is None:
                    raise RuntimeError("Session slot did not create temporary clip")
                tmp_clip.name = orig_name
                if orig_color is not None:
                    try:
                        tmp_clip.color = int(orig_color)
                    except Exception:
                        pass
                try:
                    tmp_clip.looping = orig_looping
                    tmp_clip.loop_start = orig_loop_start
                    tmp_clip.loop_end = orig_loop_end
                except Exception:
                    pass

                stage = "copy_notes"
                if notes:
                    specs = [
                        Live.Clip.MidiNoteSpecification(
                            pitch=int(n.pitch),
                            start_time=float(n.start_time),
                            duration=float(n.duration),
                            velocity=float(n.velocity),
                            mute=bool(n.mute),
                            probability=float(getattr(n, "probability", 1.0)),
                            velocity_deviation=float(getattr(n, "velocity_deviation", 0.0)),
                            release_velocity=float(getattr(n, "release_velocity", 64.0)),
                        )
                        for n in notes
                    ]
                    tmp_clip.add_new_notes(tuple(specs))

                stage = "write_env"
                written = self._write_clip_envelope(tmp_clip, param, pts)

                stage = "duplicate_to_arr"
                track.duplicate_clip_to_arrangement(tmp_clip, float(orig_start))
                return written
            finally:
                try:
                    if getattr(empty_slot, "clip", None) is not None:
                        empty_slot.delete_clip()
                except Exception:
                    pass
        except Exception as exc:
            raise RuntimeError("[%s] %s" % (stage, str(exc)))

    def _iter_all_devices(self, devices):
        for d in list(devices or []):
            yield d
            for ch in list(getattr(d, "chains", []) or []):
                for sub in self._iter_all_devices(getattr(ch, "devices", [])):
                    yield sub

    def _resolve_device(self, track, ref):
        top_devs = list(getattr(track, "devices", []))
        if isinstance(ref, int) or (isinstance(ref, str) and ref.strip().isdigit()):
            idx = int(ref)
            return top_devs[idx] if 0 <= idx < len(top_devs) else None
        needle = str(ref or "").strip().lower()
        all_devs = list(self._iter_all_devices(top_devs))
        for d in all_devs:
            if (getattr(d, "name", "") or "").lower() == needle:
                return d
        for d in all_devs:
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

    def _resolve_mixer_param(self, track, dev_ref, param_ref):
        mixer = getattr(track, "mixer_device", None)
        if mixer is None:
            return None
        d_needle = str(dev_ref or "").strip().lower()
        p_needle = str(param_ref or "").strip().lower()
        if not p_needle:
            return None
        if p_needle in ("volume", "vol", "gain", "level"):
            return getattr(mixer, "volume", None)
        if p_needle in ("pan", "panning"):
            return getattr(mixer, "panning", None)
        sends = list(getattr(mixer, "sends", []) or [])
        m_letter = re.match(r"^send[\s_-]*([a-l])$", p_needle)
        if m_letter:
            idx = ord(m_letter.group(1)) - ord("a")
            return sends[idx] if 0 <= idx < len(sends) else None
        m_num = re.match(r"^send[\s_-]*(\d+)$", p_needle)
        if m_num:
            idx = int(m_num.group(1))
            return sends[idx] if 0 <= idx < len(sends) else None
        if d_needle in ("sends", "send"):
            if len(p_needle) == 1 and "a" <= p_needle <= "l":
                idx = ord(p_needle) - ord("a")
                return sends[idx] if 0 <= idx < len(sends) else None
            if p_needle.isdigit():
                idx = int(p_needle)
                return sends[idx] if 0 <= idx < len(sends) else None
        for s in sends:
            sname = (getattr(s, "name", "") or "").lower()
            if sname == p_needle or p_needle in sname:
                return s
        return None

    def _resolve_track_automation_param(self, track, dev_ref, param_ref):
        d_needle = str(dev_ref or "").strip().lower()
        if d_needle in ("mixer", "mixer_device", "track", "track_mixer", "sends", "send"):
            return self._resolve_mixer_param(track, dev_ref, param_ref)
        device = self._resolve_device(track, dev_ref)
        if device is not None:
            param = self._resolve_param(device, param_ref)
            if param is not None:
                return param
        return self._resolve_mixer_param(track, dev_ref, param_ref)

    def _write_clip_envelope(self, clip, param, pts):
        if hasattr(clip, "clear_envelope"):
            try:
                clip.clear_envelope(param)
            except Exception:
                pass
        env = clip.automation_envelope(param)
        if env is None:
            if hasattr(clip, "create_automation_envelope"):
                env = clip.create_automation_envelope(param)
            else:
                env = clip.create_envelope(param)
        clip_len = max(0.25, float(getattr(clip, "length", 4.0)))
        raw_vals = [float(pts[idx + 1]) for idx in range(0, len(pts) - 1, 2)]
        pmin = float(param.min)
        pmax = float(param.max)
        prange = pmax - pmin
        # If caller sent normalized 0..1 SDK values for a wide-range LOM parameter, scale cleanly
        is_normalized = bool(raw_vals) and prange > 1.5 and all(0.0 <= v <= 1.0 for v in raw_vals)
        pairs = []
        for idx in range(0, len(pts) - 1, 2):
            t_beat = max(0.0, min(clip_len - 0.0625, float(pts[idx])))
            raw_v = float(pts[idx + 1])
            mapped_v = (pmin + raw_v * prange) if is_normalized else raw_v
            val = max(pmin, min(pmax, mapped_v))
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
            t = max(0.0, float(args[0]))
            try:
                song.back_to_arranger = 0
            except Exception:
                pass
            try:
                song.start_time = t
            except Exception:
                pass
            song.current_song_time = t
        elif addr == "/live/song/set/back_to_arranger":
            try:
                song.back_to_arranger = 0
            except Exception:
                pass
        elif addr == "/cadence/transport/play_range" and len(args) >= 2:
            start_b = max(0.0, float(args[0]))
            len_b = max(0.25, float(args[1]))
            use_loop = bool(args[2]) if len(args) >= 3 else True
            try:
                song.stop_playing()
            except Exception:
                pass
            try:
                song.back_to_arranger = 0
            except Exception:
                pass
            song.loop_start = start_b
            song.loop_length = len_b
            song.loop = use_loop
            try:
                song.start_time = start_b
            except Exception:
                pass
            song.current_song_time = start_b
            song.continue_playing()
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
            try:
                ti, ci = int(args[0]), int(args[1])
                dev_ref, param_ref = args[2], args[3]
                pts = args[4:]
                if ti < 0 or ti >= len(song.tracks):
                    self._reply("/cadence/clip/set_automation", [0, 0, "Track index out of range"])
                    return
                track = song.tracks[ti]
                if ci < 0 or ci >= len(track.clip_slots) or track.clip_slots[ci].clip is None:
                    self._reply("/cadence/clip/set_automation", [0, 0, "Session clip slot is empty"])
                    return
                clip = track.clip_slots[ci].clip
                param = self._resolve_track_automation_param(track, dev_ref, param_ref)
                if param is None:
                    self._reply("/cadence/clip/set_automation", [0, 0, "Device or parameter not found on track"])
                    return
                written = self._write_clip_envelope(clip, param, pts)
                self._reply("/cadence/clip/set_automation", [1, written, ""])
            except Exception as exc:
                self._reply("/cadence/clip/set_automation", [0, 0, str(exc)])
        elif addr == "/cadence/arrangement/set_automation" and len(args) >= 6:
            try:
                ti, ci = int(args[0]), int(args[1])
                dev_ref, param_ref = args[2], args[3]
                pts = args[4:]
                if ti < 0 or ti >= len(song.tracks):
                    self._reply("/cadence/arrangement/set_automation", [0, 0, "Track index out of range"])
                    return
                track = song.tracks[ti]
                arr_clips = list(getattr(track, "arrangement_clips", []))
                if ci < 0 or ci >= len(arr_clips):
                    self._reply("/cadence/arrangement/set_automation", [0, 0, "Arrangement clip index out of range"])
                    return
                clip = arr_clips[ci]
                param = self._resolve_track_automation_param(track, dev_ref, param_ref)
                if param is None:
                    self._reply("/cadence/arrangement/set_automation", [0, 0, "Device or parameter not found on track"])
                    return
                track_name = str(getattr(track, "name", "") or "")
                clip_name = str(getattr(clip, "name", "") or "")
                param_name = str(getattr(param, "name", "") or "")
                try:
                    written = self._write_clip_envelope(clip, param, pts)
                except Exception as direct_exc:
                    if "session clip" in str(direct_exc).lower():
                        written = self._write_arrangement_envelope_via_session_bridge(track, clip, param, pts)
                    else:
                        raise direct_exc
                self.log_message("[CadenceOSC] Arrangement automation written: track=%s clip=%s param=%s points=%d" % (track_name, clip_name, param_name, written))
                self._reply("/cadence/arrangement/set_automation", [1, written, ""])
            except Exception as exc:
                self.log_message("[CadenceOSC] Arrangement automation error: %s\n%s" % (str(exc), traceback.format_exc()))
                self._reply("/cadence/arrangement/set_automation", [0, 0, str(exc)])
        elif addr in ("/cadence/browser/load", "/cadence/browser/load_exact") and len(args) >= 2:
            try:
                ti = int(args[0])
                needle = str(args[1]).strip().lower()
                category = str(args[2]).strip().lower() if len(args) >= 3 else "all"
                exact = addr == "/cadence/browser/load_exact"
                target = song.master_track if ti == -1 else (song.tracks[ti] if 0 <= ti < len(song.tracks) else None)
                if exact and (target is None or len(args) < 4 or target.name != str(args[3])):
                    self._reply(addr, [0, ""])
                    return
                browser = self.application().browser
                match = self._search_browser_scored(self._browser_roots(category), needle, category, exact=exact)
                if match is not None:
                    previous_track = song.view.selected_track
                    try:
                        if target is not None:
                            song.view.selected_track = target
                        browser.load_item(match)
                    finally:
                        if exact:
                            song.view.selected_track = previous_track
                    self._reply(addr, [1, match.name])
                else:
                    self._reply(addr, [0, ""])
            except Exception as exc:
                self.log_message("[CadenceOSC] browser/load error: %s" % str(exc))
                self._reply(addr, [0, ""])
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
        elif addr == "/cadence/browser/inventory":
            category = str(args[0]).strip().lower() if len(args) >= 1 else "plugins"
            limit = max(1, min(200, int(args[1]) if len(args) >= 2 else 150))
            root = self._inventory_root(category)
            entries = []
            self._collect_inventory(root, entries, limit, skip_audio=(category != "samples"))
            self._reply("/cadence/browser/inventory", [category] + entries)
