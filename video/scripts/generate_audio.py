import json
import math
import os
import random
import struct
import subprocess
import sys
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
AUDIO_DIR = ROOT / "public" / "audio"
AUDIO_DIR.mkdir(parents=True, exist_ok=True)
TIMING_TS = ROOT / "src" / "audioTiming.ts"

SR = 44100


def clamp(x: float) -> float:
    return max(-1.0, min(1.0, x))


def write_stereo_wav(path: Path, left: list[float], right: list[float], gain: float = 0.92):
    n = min(len(left), len(right))
    peak = 1e-6
    for i in range(n):
        a = abs(left[i])
        b = abs(right[i])
        if a > peak:
            peak = a
        if b > peak:
            peak = b
    scale = gain / peak if peak > gain else 1.0
    buf = bytearray(n * 4)
    for i in range(n):
        l_val = int(clamp(left[i] * scale) * 32767)
        r_val = int(clamp(right[i] * scale) * 32767)
        struct.pack_into("<hh", buf, i * 4, l_val, r_val)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(buf)


def one_pole_lp(samples: list[float], cutoff_hz: float) -> list[float]:
    rc = 1.0 / (2.0 * math.pi * cutoff_hz)
    dt = 1.0 / SR
    alpha = dt / (rc + dt)
    out = [0.0] * len(samples)
    y = 0.0
    for i, x in enumerate(samples):
        y += alpha * (x - y)
        out[i] = y
    return out


def one_pole_hp(samples: list[float], cutoff_hz: float) -> list[float]:
    rc = 1.0 / (2.0 * math.pi * cutoff_hz)
    dt = 1.0 / SR
    alpha = rc / (rc + dt)
    out = [0.0] * len(samples)
    y = 0.0
    prev_x = 0.0
    for i, x in enumerate(samples):
        y = alpha * (y + x - prev_x)
        prev_x = x
        out[i] = y
    return out


def make_impact():
    dur = 1.15
    n = int(SR * dur)
    l = [0.0] * n
    r = [0.0] * n
    rng = random.Random(42)
    phase = 0.0
    for i in range(n):
        t = i / SR
        freq = 125.0 * math.exp(-t * 9.0) + 38.0
        phase += 2.0 * math.pi * freq / SR
        sub = math.sin(phase) * math.exp(-t * 3.8)
        punch = math.sin(2.0 * math.pi * 240.0 * t) * math.exp(-t * 48.0) * 0.45
        noise = (rng.uniform(-1, 1)) * math.exp(-t * 28.0) * 0.25
        val = sub * 0.9 + punch + noise
        l[i] = val
        r[i] = val * 0.98 + noise * 0.08
    l = one_pole_lp(l, 900)
    r = one_pole_lp(r, 900)
    write_stereo_wav(AUDIO_DIR / "sfx-impact.wav", l, r, 0.92)


def make_whoosh():
    dur = 0.55
    n = int(SR * dur)
    rng = random.Random(101)
    raw_l = [rng.uniform(-1, 1) for _ in range(n)]
    raw_r = [rng.uniform(-1, 1) for _ in range(n)]
    l = [0.0] * n
    r = [0.0] * n
    yl = yr = 0.0
    for i in range(n):
        u = i / n
        env = math.sin(math.pi * u) ** 1.7
        cutoff = 280.0 + 2600.0 * (math.sin(math.pi * u) ** 2.0)
        rc = 1.0 / (2.0 * math.pi * cutoff)
        alpha = (1.0 / SR) / (rc + 1.0 / SR)
        yl += alpha * (raw_l[i] - yl)
        yr += alpha * (raw_r[i] - yr)
        pan_l = math.cos(u * math.pi * 0.5)
        pan_r = math.sin(u * math.pi * 0.5)
        l[i] = yl * env * (0.55 + 0.45 * pan_l)
        r[i] = yr * env * (0.55 + 0.45 * pan_r)
    l = one_pole_hp(l, 160)
    r = one_pole_hp(r, 160)
    write_stereo_wav(AUDIO_DIR / "sfx-whoosh.wav", l, r, 0.72)


def make_riser():
    dur = 1.35
    n = int(SR * dur)
    rng = random.Random(77)
    l = [0.0] * n
    r = [0.0] * n
    p1 = p2 = 0.0
    yl = yr = 0.0
    for i in range(n):
        u = i / n
        env = (u ** 2.2) * (1.0 - max(0.0, (u - 0.92) / 0.08))
        f = 180.0 * (2.0 ** (u * 2.2))
        p1 += 2.0 * math.pi * f / SR
        p2 += 2.0 * math.pi * (f * 1.503) / SR
        tone = (math.sin(p1) * 0.55 + math.sin(p2) * 0.3) * env
        cutoff = 300.0 + 4200.0 * (u ** 2.0)
        alpha = (1.0 / SR) / (1.0 / (2.0 * math.pi * cutoff) + 1.0 / SR)
        yl += alpha * (rng.uniform(-1, 1) - yl)
        yr += alpha * (rng.uniform(-1, 1) - yr)
        l[i] = tone + yl * env * 0.42
        r[i] = tone + yr * env * 0.42
    write_stereo_wav(AUDIO_DIR / "sfx-riser.wav", l, r, 0.8)


def make_tap():
    dur = 0.14
    n = int(SR * dur)
    l = [0.0] * n
    r = [0.0] * n
    for i in range(n):
        t = i / SR
        f1 = 1650.0 * math.exp(-t * 24.0) + 920.0
        click = math.sin(2.0 * math.pi * f1 * t) * math.exp(-t * 55.0)
        body = math.sin(2.0 * math.pi * 480.0 * t) * math.exp(-t * 40.0) * 0.4
        v = click * 0.8 + body
        l[i] = v
        r[i] = v
    write_stereo_wav(AUDIO_DIR / "sfx-tap.wav", l, r, 0.78)


def make_pop():
    dur = 0.18
    n = int(SR * dur)
    l = [0.0] * n
    r = [0.0] * n
    phase = 0.0
    for i in range(n):
        t = i / SR
        freq = 360.0 + 520.0 * (1.0 - math.exp(-t * 38.0))
        phase += 2.0 * math.pi * freq / SR
        env = math.sin(min(1.0, t / 0.012) * math.pi * 0.5) * math.exp(-t * 28.0)
        v = math.sin(phase) * env
        l[i] = v
        r[i] = v
    write_stereo_wav(AUDIO_DIR / "sfx-pop.wav", l, r, 0.72)


def make_pulse():
    dur = 0.65
    n = int(SR * dur)
    l = [0.0] * n
    r = [0.0] * n
    for i in range(n):
        t = i / SR
        env = (1.0 - math.exp(-t * 70.0)) * math.exp(-t * 6.5)
        a = math.sin(2.0 * math.pi * 587.33 * t) * 0.55
        b = math.sin(2.0 * math.pi * 880.0 * t) * 0.35
        c = math.sin(2.0 * math.pi * 1174.66 * t) * 0.18 * math.exp(-t * 10.0)
        l[i] = (a + b + c) * env
        r[i] = (a + b * 0.95 + c * 1.05) * env
    write_stereo_wav(AUDIO_DIR / "sfx-pulse.wav", l, r, 0.75)


def make_alert():
    dur = 0.52
    n = int(SR * dur)
    l = [0.0] * n
    r = [0.0] * n
    for i in range(n):
        t = i / SR
        v = 0.0
        # Two gentle glass bell notes: E5 -> B5
        if t < 0.28:
            e1 = (1.0 - math.exp(-t * 90.0)) * math.exp(-t * 14.0)
            v += (math.sin(2 * math.pi * 659.25 * t) + 0.3 * math.sin(2 * math.pi * 1318.5 * t)) * e1 * 0.65
        if t >= 0.12:
            t2 = t - 0.12
            e2 = (1.0 - math.exp(-t2 * 90.0)) * math.exp(-t2 * 9.5)
            v += (math.sin(2 * math.pi * 987.77 * t2) + 0.25 * math.sin(2 * math.pi * 1975.5 * t2)) * e2 * 0.8
        l[i] = v
        r[i] = v
    write_stereo_wav(AUDIO_DIR / "sfx-alert.wav", l, r, 0.78)


def make_done():
    dur = 0.58
    n = int(SR * dur)
    l = [0.0] * n
    r = [0.0] * n
    notes = [(0.0, 523.25), (0.075, 659.25), (0.15, 783.99)]
    for i in range(n):
        t = i / SR
        v = 0.0
        for start, freq in notes:
            if t >= start:
                dt = t - start
                env = (1.0 - math.exp(-dt * 110.0)) * math.exp(-dt * 9.0)
                v += (math.sin(2 * math.pi * freq * dt) * 0.7 + math.sin(2 * math.pi * freq * 2.0 * dt) * 0.2) * env
        l[i] = v
        r[i] = v
    write_stereo_wav(AUDIO_DIR / "sfx-done.wav", l, r, 0.76)


def synth_bgm(name: str, dur_sec: float, bpm: float, mode: str):
    n = int(SR * dur_sec)
    l = [0.0] * n
    r = [0.0] * n
    rng = random.Random(hash(name) & 0xFFFFFFFF)
    beat_sec = 60.0 / bpm

    # Chord progressions (Hz)
    if mode == "cyber":
        # Dm9 -> Bbmaj7 -> Fmaj7 -> Csus2
        chords = [
            (73.42, [146.83, 220.00, 261.63, 329.63]),
            (58.27, [116.54, 174.61, 220.00, 293.66]),
            (87.31, [174.61, 220.00, 261.63, 329.63]),
            (65.41, [130.81, 196.00, 261.63, 293.66]),
        ]
        lp_cut = 1400.0
    elif mode == "minimal":
        # Cmaj9 -> Am9 -> Fmaj9 -> G6
        chords = [
            (130.81, [261.63, 329.63, 392.00, 493.88, 587.33]),
            (110.00, [220.00, 261.63, 329.63, 392.00, 493.88]),
            (87.31, [174.61, 220.00, 261.63, 329.63, 392.00]),
            (98.00, [196.00, 246.94, 293.66, 329.63, 440.00]),
        ]
        lp_cut = 1700.0
    elif mode == "upbeat":
        # Gmaj7 -> Em7 -> Cmaj7 -> D6
        chords = [
            (98.00, [196.00, 246.94, 293.66, 369.99]),
            (82.41, [164.81, 196.00, 246.94, 293.66]),
            (65.41, [130.81, 196.00, 246.94, 329.63]),
            (73.42, [146.83, 220.00, 246.94, 369.99]),
        ]
        lp_cut = 2100.0
    else:  # concept
        # Em9 -> Cmaj9 -> Gmaj7 -> Dsus4
        chords = [
            (82.41, [164.81, 246.94, 293.66, 369.99, 493.88]),
            (65.41, [130.81, 196.00, 246.94, 329.63, 440.00]),
            (98.00, [196.00, 246.94, 293.66, 369.99, 493.88]),
            (73.42, [146.83, 220.00, 293.66, 392.00, 440.00]),
        ]
        lp_cut = 1850.0

    bar_sec = beat_sec * 4.0
    for i in range(n):
        t = i / SR
        bar_idx = int(t / bar_sec) % len(chords)
        bar_t = t % bar_sec
        beat_idx = int(t / beat_sec)
        beat_t = t % beat_sec
        sub_t = t % (beat_sec * 0.5)

        bass_f, notes = chords[bar_idx]

        # Global fade in / out
        fade = min(1.0, t / 0.8) * min(1.0, (dur_sec - t) / 1.4)
        fade = max(0.0, fade)

        # Warm stereo pad
        pad_env = 0.7 + 0.3 * math.sin(math.pi * (bar_t / bar_sec))
        pad_l = 0.0
        pad_r = 0.0
        for idx, nf in enumerate(notes):
            detune = 1.0 + (idx - 1.5) * 0.0022
            s1 = math.sin(2.0 * math.pi * nf * t)
            s2 = math.sin(2.0 * math.pi * nf * detune * t + idx * 0.7)
            pad_l += (s1 * 0.6 + s2 * 0.4) * 0.14
            pad_r += (s2 * 0.6 + s1 * 0.4) * 0.14
        pad_l *= pad_env
        pad_r *= pad_env

        # Bass pulse
        if mode in ("cyber", "concept"):
            bass_env = math.exp(-sub_t * 6.5) * (0.85 if (beat_idx % 2 == 0) else 0.65)
            bass = (math.sin(2.0 * math.pi * bass_f * t) * 0.75 + math.sin(2.0 * math.pi * bass_f * 2.0 * t) * 0.25) * bass_env * 0.48
        elif mode == "upbeat":
            bass_env = math.exp(-beat_t * 5.2)
            bass = math.sin(2.0 * math.pi * bass_f * t) * bass_env * 0.38
        else:  # minimal Rhodes bass
            bass_env = math.exp(-bar_t * 1.1)
            bass = math.sin(2.0 * math.pi * bass_f * t) * bass_env * 0.32

        # Pluck / Arpeggio
        arp_step = int(t / (beat_sec * 0.5))
        arp_f = notes[arp_step % len(notes)] * (2.0 if mode != "minimal" else 1.0)
        arp_env = math.exp(-sub_t * (12.0 if mode == "upbeat" else 9.0))
        if mode == "minimal":
            # Gentle Rhodes chord hits on beat 0 and beat 2.5
            arp = math.sin(2.0 * math.pi * arp_f * t) * math.exp(-beat_t * 6.0) * 0.14
        elif mode == "concept":
            arp = (math.sin(2.0 * math.pi * arp_f * t) * 0.7 + math.sin(2.0 * math.pi * arp_f * 2.0 * t) * 0.18) * arp_env * 0.16
        else:
            arp = math.sin(2.0 * math.pi * arp_f * t) * arp_env * 0.18

        # Soft percussion
        kick = 0.0
        hat = 0.0
        if mode in ("cyber", "upbeat"):
            # Four-on-the-floor soft kick
            kf = 110.0 * math.exp(-beat_t * 22.0) + 44.0
            kick = math.sin(2.0 * math.pi * kf * beat_t) * math.exp(-beat_t * 14.0) * (0.42 if mode == "cyber" else 0.30)
            # Off-beat subtle shaker/hat
            if sub_t < 0.055 and (arp_step % 2 == 1):
                hat = rng.uniform(-1, 1) * math.exp(-sub_t * 65.0) * 0.06
        elif mode == "concept":
            if beat_idx % 2 == 0:
                kf = 95.0 * math.exp(-beat_t * 18.0) + 40.0
                kick = math.sin(2.0 * math.pi * kf * beat_t) * math.exp(-beat_t * 10.0) * 0.36

        pan_arp_l = 0.65 if (arp_step % 2 == 0) else 0.35
        pan_arp_r = 1.0 - pan_arp_l

        l[i] = (pad_l + bass + arp * pan_arp_l + kick + hat) * fade
        r[i] = (pad_r + bass + arp * pan_arp_r + kick - hat * 0.7) * fade

    l = one_pole_lp(l, lp_cut)
    r = one_pole_lp(r, lp_cut)
    wav_path = AUDIO_DIR / f"{name}.wav"
    mp3_path = AUDIO_DIR / f"{name}.mp3"
    write_stereo_wav(wav_path, l, r, 0.85)
    subprocess.run(
        ["ffmpeg", "-y", "-i", str(wav_path), "-b:a", "160k", str(mp3_path)],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    wav_path.unlink(missing_ok=True)


def ffprobe_duration(path: Path) -> float:
    out = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        text=True,
    ).strip()
    return float(out)


def trim_silence(src_mp3: Path, dst_mp3: Path):
    # Trim leading & trailing dead air while preserving natural breath
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-i",
            str(src_mp3),
            "-af",
            "silenceremove=start_periods=1:start_silence=0.04:start_threshold=-42dB,areverse,silenceremove=start_periods=1:start_silence=0.08:start_threshold=-42dB,areverse,loudnorm=I=-16:TP=-1.5:LRA=11",
            "-b:a",
            "160k",
            str(dst_mp3),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


VO_SCRIPTS = {
    "s1_01": ("zh-CN-YunjianNeural", "+10%", "+0Hz", "离开电脑，你的AI就停工了？"),
    "s1_02": ("zh-CN-YunjianNeural", "+10%", "+0Hz", "Claude、Codex、Cursor，多个桌面端，全都收进一部手机。"),
    "s1_03": ("zh-CN-YunjianNeural", "+10%", "+0Hz", "手机轻点一下，电脑上的AI桌面端实时接管，继续干活。"),
    "s1_04": ("zh-CN-YunjianNeural", "+8%", "+0Hz", "不调API，不重复花钱，直连本机原有会话。"),
    "s1_05": ("zh-CN-YunjianNeural", "+4%", "+0Hz", "一台手机，遥控全套桌面AI。MirrorMixCloud。"),

    "s2_01": ("zh-CN-XiaoxiaoNeural", "+5%", "+0Hz", "把 Claude、Codex、Cursor 全装进手机，是什么体验？"),
    "s2_02": ("zh-CN-XiaoxiaoNeural", "+5%", "+0Hz", "以前写代码，总得守在工位来回切窗口。现在，手机里一个极简会话台，所有AI排排坐。"),
    "s2_03": ("zh-CN-XiaoxiaoNeural", "+5%", "+0Hz", "人离开电脑，也能随时切工具、看进度、发指令，桌面端同步响应。"),
    "s2_04": ("zh-CN-XiaoxiaoNeural", "+3%", "+0Hz", "多AI聚合，手机直控桌面端。MirrorMixCloud，让效率跟得上你的节奏。"),

    "s3_01": ("zh-CN-YunxiNeural", "+12%", "+2Hz", "装了一堆顶级AI，结果一离开电脑，全卡在等你确认，原地干瞪眼？"),
    "s3_02": ("zh-CN-YunxiNeural", "+12%", "+2Hz", "手机弹个提醒，点开直接接管电脑上跑着的会话！"),
    "s3_03": ("zh-CN-YunxiNeural", "+13%", "+2Hz", "地铁上点一下Cursor继续写，买咖啡切Claude看进度，躺床上还能给Codex派新活。"),
    "s3_04": ("zh-CN-YunxiNeural", "+10%", "+0Hz", "电脑替你加班，手机当遥控器。试试 MirrorMixCloud。"),
}


def generate_voiceovers() -> dict[str, float]:
    durations: dict[str, float] = {}
    for key, (voice, rate, pitch, text) in VO_SCRIPTS.items():
        raw_path = AUDIO_DIR / f"vo-{key}-raw.mp3"
        final_path = AUDIO_DIR / f"vo-{key}.mp3"
        cmd = [
            "edge-tts",
            "--voice",
            voice,
            f"--rate={rate}",
            f"--pitch={pitch}",
            "--text",
            text,
            "--write-media",
            str(raw_path),
        ]
        subprocess.run(cmd, check=True)
        trim_silence(raw_path, final_path)
        raw_path.unlink(missing_ok=True)
        durations[key] = round(ffprobe_duration(final_path), 3)
        print(f"VO {key}: {durations[key]:.2f}s -> {text}")
    return durations


def main():
    only_sfx = "--only-sfx" in sys.argv
    only_vo = "--only-vo" in sys.argv

    if not only_vo:
        print("Generating SFX...")
        make_impact()
        make_whoosh()
        make_riser()
        make_tap()
        make_pop()
        make_pulse()
        make_alert()
        make_done()
        print("Generating BGM beds...")
        synth_bgm("bgm-cyber", 26.0, 120.0, "cyber")
        synth_bgm("bgm-minimal", 30.0, 96.0, "minimal")
        synth_bgm("bgm-upbeat", 26.0, 120.0, "upbeat")
        synth_bgm("bgm-concept", 18.0, 100.0, "concept")

    durations: dict[str, float] = {}
    if not only_sfx:
        print("Generating edge-tts voiceovers...")
        durations = generate_voiceovers()
        TIMING_TS.parent.mkdir(parents=True, exist_ok=True)
        ts_content = (
            "// Auto-generated by scripts/generate_audio.py\n"
            "export const VO_DURATIONS = "
            + json.dumps(durations, indent=2)
            + " as const;\n\n"
            "export const FPS = 30;\n"
            "export const secToFrames = (sec: number) => Math.ceil(sec * FPS);\n"
        )
        TIMING_TS.write_text(ts_content, encoding="utf-8")
        print(f"Wrote {TIMING_TS}")


if __name__ == "__main__":
    main()
