"""Self-made benchmark videos: drawn slides or moving shots, plus macOS speech with known caption times.

Nothing here comes from the network or from anyone else's video. Files are written to a
gitignored folder and are never committed.
"""
import random
import shutil
import subprocess
import wave

BASE_SECONDS = 300
FPS = 30
VOICE = 'Samantha'
SAMPLE_RATE = 22050

# Original narration for this repository. It is cycled to fill five minutes, then looped.
SENTENCES = [
    'Welcome to this short course on keeping a small workshop organised.',
    'We will start with the bench, because every other habit depends on it.',
    'Clear the surface completely before you begin, and put back only what the next task needs.',
    'A tool that has no home will always end up on top of the thing you are looking for.',
    'Next, think about how materials arrive and how they leave.',
    'Write the date on every box when it comes through the door.',
    'If a box has not been opened after six months, decide whether it still deserves the space.',
    'Good labels are short, and they face the person who has to read them.',
    'Use one word for the contents and one number for the shelf.',
    'When two people share a room, agree on the labels before you agree on the shelves.',
    'Now consider light, which is the cheapest improvement most rooms can get.',
    'Place one lamp behind your shoulder and another low on the opposite side.',
    'Shadows should fall away from your hands, not across the line you are cutting.',
    'Measure twice is old advice, but the second measurement should use a different method.',
    'If the tape and the template disagree, stop and find out why.',
    'A mistake found on paper costs a minute, and a mistake found in oak costs a morning.',
    'Let us talk about sharpening, which people avoid because it feels slow.',
    'Five strokes at the end of each day are easier than fifty at the end of the month.',
    'Keep the stone flat, keep the angle steady, and count out loud if it helps.',
    'You can hear when an edge is ready, because the scratching sound becomes a whisper.',
    'Glue has its own clock, and it does not care about your plans.',
    'Set out every clamp first, and practise the assembly once without any glue.',
    'Wipe the joint while it is wet, or you will be scraping it when it is dry.',
    'While you wait, sweep the floor and write down what you would change next time.',
    'That notebook becomes the most useful tool you own.',
    'Record the size, the timber, the finish, and one honest sentence about the result.',
    'After ten projects you will see a pattern, and the pattern is your real teacher.',
    'Finally, leave the room ready for the person who arrives tomorrow.',
    'Usually that person is you, a little tired, and grateful for the clean bench.',
    'Thank you for listening, and enjoy the quiet sound of a job that is properly finished.',
]


def ffmpeg(*args, stdin=None):
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', *map(str, args)], input=stdin, check=True)


def missing_tools():
    return [name for name in ('ffmpeg', 'ffprobe', 'say') if shutil.which(name) is None]


def timestamp(seconds):
    whole, ms = divmod(round(seconds * 1000), 1000)
    return f'{whole // 3600:02d}:{whole // 60 % 60:02d}:{whole % 60:02d}.{ms:03d}'


def build_vtt(cues, repeats=1, period=0.0):
    """Repeat (start, end, text) cues every `period` seconds."""
    blocks = ['WEBVTT', '']
    for index in range(repeats):
        for start, end, text in cues:
            offset = index * period
            blocks += [f'{timestamp(start + offset)} --> {timestamp(end + offset)}', text, '']
    return '\n'.join(blocks)


def make_speech(folder, seconds):
    """Speak whole sentences until the time is full, then pad with silence. Returns the exact cue times."""
    parts = []
    for index, text in enumerate(SENTENCES):
        path = folder / f'sentence-{index:02d}.wav'
        if not path.exists():
            subprocess.run(['say', '-v', VOICE, '-o', str(path), f'--data-format=LEI16@{SAMPLE_RATE}', text], check=True)
        with wave.open(str(path)) as stream:
            parts.append((text, stream.readframes(stream.getnframes())))
    pause = b'\0\0' * int(SAMPLE_RATE * 0.35)
    size, audio, cues = int(seconds * SAMPLE_RATE) * 2, bytearray(), []
    while True:
        text, data = parts[len(cues) % len(parts)]
        if len(audio) + len(data) > size:
            break
        start = len(audio) / 2 / SAMPLE_RATE
        audio += data
        cues.append((start, len(audio) / 2 / SAMPLE_RATE, text))
        audio += pause
    audio = bytes(audio[:size]).ljust(size, b'\0')
    target = folder / f'speech-{seconds}.wav'
    with wave.open(str(target), 'wb') as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(SAMPLE_RATE)
        stream.writeframes(audio)
    return target, cues


def ppm(width, height, rows):
    return b'P6\n%d %d\n255\n' % (width, height) + b''.join(map(bytes, rows))


def slide(rng, width=320, height=180):
    """One slide: a plain background, a title bar and lines of text-like glyphs."""
    paper = rng.choice([(248, 248, 244), (24, 28, 40), (232, 240, 250), (40, 24, 52), (252, 240, 220)])
    ink = bytes((30, 32, 40) if sum(paper) > 380 else (235, 235, 230))
    accent = bytes(rng.choice([(200, 60, 70), (40, 120, 200), (60, 150, 90)]))
    rows = [bytearray(bytes(paper) * width) for _ in range(height)]
    title = rng.randint(80, 200)
    for y in range(12, 22):
        rows[y][20 * 3:(20 + title) * 3] = accent * title
    glyphs = [[rng.getrandbits(4) for _ in range(6)] for _ in range(26)]
    for line in range(rng.randint(5, 11)):
        x, top = 20, 36 + line * 12
        for _ in range(rng.randint(4, 9)):
            for _ in range(rng.randint(2, 9)):
                for dy, bits in enumerate(rng.choice(glyphs)):
                    for dx in range(4):
                        if bits >> dx & 1 and x + dx < width - 20:
                            rows[top + dy][(x + dx) * 3:(x + dx + 1) * 3] = ink
                x += 5
            x += 5
    return ppm(width, height, rows)


def texture(rng, width=80, height=45):
    """Random colour cells. Scaled up and panned, they give every pixel something to do."""
    return ppm(width, height, [bytearray(rng.randbytes(width * 3)) for _ in range(height)])


ENCODE = ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', FPS * 5,
          '-maxrate', '1500k', '-bufsize', '3000k', '-crf', '23', '-c:a', 'aac', '-b:a', '96k', '-shortest']


def make_static(audio, target, seconds, slide_seconds=15):
    rng = random.Random(1)
    images = b''.join(slide(rng) for _ in range(-(-seconds // slide_seconds)))
    ffmpeg('-f', 'image2pipe', '-c:v', 'ppm', '-framerate', f'1/{slide_seconds}', '-i', '-', '-i', audio,
           '-vf', f'scale=1280:720:flags=neighbor,fps={FPS}', *ENCODE, '-t', seconds, target, stdin=images)


def make_motion(audio, target, seconds, shot_seconds=5, size=(1280, 720)):
    """Constant panning plus noise, with a hard cut (new position and colours) every shot."""
    width, height = size
    shot = f'floor(t/{shot_seconds})'
    pan = f"crop={width}:{height}:x='mod({shot}*977+t*90,iw-ow)':y='mod({shot}*613+t*50,ih-oh)'"
    ffmpeg('-loop', '1', '-framerate', FPS, '-f', 'image2pipe', '-c:v', 'ppm', '-i', '-', '-i', audio,
           '-vf', f"scale=2880:1620:flags=bicubic,loop=-1:1:0,setpts=N/{FPS}/TB,{pan},"
                  f"hue=h='{shot}*47',noise=alls=8:allf=t,fps={FPS}",
           *ENCODE, '-t', seconds, target, stdin=texture(random.Random(2)))


def make_fixture(folder, visual, minutes):
    """Return {'video', 'vtt', 'seconds'}. Long videos repeat the five-minute one without re-encoding."""
    seconds = round(minutes * 60)
    base_seconds = min(seconds, BASE_SECONDS)
    video, vtt = folder / f'{visual}-{minutes}.mp4', folder / f'{visual}-{minutes}.vtt'
    audio, cues = make_speech(folder, base_seconds)
    if not video.exists():
        if seconds > BASE_SECONDS:
            base = make_fixture(folder, visual, BASE_SECONDS // 60)['video']
            ffmpeg('-stream_loop', '-1', '-i', base, '-c', 'copy', '-t', seconds, video)
        elif visual == 'static':
            make_static(audio, video, seconds)
        elif visual == 'motion':
            make_motion(audio, video, seconds)
        else:
            make_motion(audio, video, seconds, shot_seconds=3, size=(720, 1280))
    vtt.write_text(build_vtt(cues, repeats=seconds // base_seconds, period=base_seconds), encoding='utf-8')
    return {'video': video, 'vtt': vtt, 'seconds': seconds}
