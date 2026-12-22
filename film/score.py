"""Kuroi teaser score, 41.6 s, made from scratch in numpy: python3 score.py out/score.wav

150 BPM, so one beat is 0.4 s, one Monad block. The clock tick is the chain. Two plucked voices play the two prices,
a step apart until a trade pulls them together. The loan falls down the scale, there is a breath of silence, and the
bolt lands. The drop is the moment the bolt completes the logo. Times match teaser.html: move one, move the other.
"""
import sys, wave
import numpy as np

SR, BEAT, DUR = 48000, 0.4, 41.6
N = int(SR * DUR)
rng = np.random.default_rng(23)
NOTES = {n: i for i, n in enumerate(['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'])}
hz = lambda s: 440 * 2 ** ((NOTES[s[:-1]] + 12 * (int(s[-1]) + 1) - 69) / 12)
T = lambda d: np.arange(int(SR * d)) / SR


def filt(x, lo=0, hi=1e9, slope=2):
    """Band filter with soft edges."""
    f = np.fft.rfftfreq(len(x), 1 / SR) + 1e-6
    return np.fft.irfft(np.fft.rfft(x) / np.sqrt(1 + (lo / f) ** (2 * slope)) / np.sqrt(1 + (f / hi) ** (2 * slope)), len(x))


noise = lambda d: rng.uniform(-1, 1, int(SR * d))
fade = lambda x, a=.003, r=.03: x * np.minimum(1, np.arange(len(x)) / (SR * a)) * np.minimum(1, (len(x) - np.arange(len(x))) / (SR * r))
bus = {}


def add(name, t, x, vel=1.0, pan=0.0):
    b = bus.setdefault(name, np.zeros((N + SR * 4, 2)))
    i = max(0, int(t * SR))
    n = min(len(x), len(b) - i)
    b[i:i + n, 0] += x[:n] * vel * np.cos((pan + 1) * np.pi / 4) * 1.414
    b[i:i + n, 1] += x[:n] * vel * np.sin((pan + 1) * np.pi / 4) * 1.414


def pluck(f, d=1.6, bright=.5):
    """A plucked string: noise going round a loop that gets duller each time."""
    p = SR / f
    m = int(p - .38)  # the averaging below delays each trip by another .38 of a sample
    y = np.zeros(int(SR * d * 1.02) + 2 * m)
    y[:m] = filt(np.tile(noise(m / SR + .001)[:m], 3), 0, 1500 + 7000 * bright)[m:2 * m]
    g = 10 ** (-3 / (f * np.interp(f, [100, 900], [2.6, 1.1])))
    for k in range(1, len(y) // m):
        a = y[(k - 1) * m:k * m]
        y[k * m:(k + 1) * m] = g * (.62 * a + .38 * np.roll(a, 1))
    y = np.interp(np.arange(int(SR * d)) * ((m + .38) / p), np.arange(len(y)), y)
    return fade(y / (np.abs(y).max() + 1e-9), .001, .2)


def kick(d=.42, f=46):
    t = T(d)
    return fade(np.sin(2 * np.pi * np.cumsum(f + 120 * np.exp(-t / .022)) / SR) * np.exp(-t / .16), .001)


def drum(f=78, d=.9):
    """A big low skin drum."""
    t = T(d)
    body = np.sin(2 * np.pi * np.cumsum(f * (1 + .5 * np.exp(-t / .03))) / SR) * np.exp(-t / .24)
    return fade(body + .5 * filt(noise(d), 150, 900) * np.exp(-t / .06), .001)


def tick(high):
    t, f = T(.06), 2350 if high else 1760
    return fade((np.sin(2 * np.pi * f * t) + .5 * np.sin(2 * np.pi * f * 2.76 * t)) * np.exp(-t / .009), .0005, .01)


def snap():
    t = T(.3)
    return fade(filt(noise(.3), 900, 7000) * (np.exp(-t / .055) + .7 * np.exp(-((t - .012) / .004) ** 2)), .001)


def hat():
    return fade(filt(noise(.07), 7000, 15000) * np.exp(-T(.07) / .016), .001, .01)


def pad(names, d, cut=1100):
    t = T(d + 1.4)
    x = np.zeros(len(t))
    for n in names:
        for det in (.9965, 1, 1.004):
            f = hz(n) * det
            for h in range(1, 12):
                x += np.sin(2 * np.pi * f * h * t + rng.uniform(0, 6.28)) / h
    return filt(x, 60, cut) * np.minimum(1, t / .5) * np.clip((d + 1.4 - t) / 1.4, 0, 1) / len(names) / 4


def bass(n, d):
    t, f = T(d), hz(n)
    x = np.sin(2 * np.pi * f * t) + .45 * np.sign(np.sin(2 * np.pi * f * t)) * np.exp(-t / .12)
    return fade(np.tanh(1.5 * filt(x, 25, 500)) * (.6 + .4 * np.exp(-t / .1)), .004, .05)


def bell(n, d=2.6):
    t, f = T(d), hz(n)
    return fade(sum(a * np.sin(2 * np.pi * f * r * t) * np.exp(-t / e) for r, a, e in [(1, 1, .8), (2.01, .5, .45), (3.9, .22, .16), (5.8, .1, .07)]), .001, .3)


def rise(d):
    """Air opening up into a hit, cut short just before it."""
    x = noise(d)
    k = np.linspace(0, 1, len(x))
    return fade((filt(x, 300, 1200) * (1 - k) + filt(x, 1500, 9000) * k) * k ** 2.6, .01, .02)


def boom(d=3.4):
    t = T(d)
    return fade(np.sin(2 * np.pi * np.cumsum(36 + 70 * np.exp(-t / .07)) / SR) * np.exp(-t / .85) + .35 * filt(noise(d), 30, 260) * np.exp(-t / .5), .002, .3)


def crack(d=2.6):
    """Thunder: a hard snap, then torn echoes rolling away."""
    t = T(d)
    x = filt(noise(d), 700, 9000) * np.exp(-t / .045)
    for at, v, e in [(.05, .7, .09), (.13, .45, .14), (.27, .32, .25), (.5, .2, .5)]:
        x += filt(noise(d), 90, 1400) * v * (t > at) * np.exp(-np.maximum(0, t - at) / e)
    return fade(x, .0005, .4)


HIT, LAND = 17.6, 25.6
B = lambda beat: beat * BEAT

# the chain: one tick a block, silent for a moment before each hit
for i in range(int(DUR / BEAT)):
    t, lead = B(i), i < 12
    if HIT - .5 < t < HIT + 1.1 or LAND - .5 < t < LAND + .3:
        continue
    add('tick', t, tick(i % 4 == 0), (.34 if lead else .15) * (1.25 if i % 4 == 0 else 1), .25 if i % 2 else -.25)
    if lead and i % 2 == 0:
        add('drum', t, drum(62), .34 + .03 * i)

# harmony: first beat, length in beats, chord (D minor)
for at, beats, ch in [(0, 12, ['D2', 'A2']), (12, 8, ['D2', 'A2', 'D3', 'F3']), (20, 8, ['Bb1', 'F2', 'D3', 'F3']), (28, 6, ['C2', 'G2', 'E3', 'G3']),
                      (34, 9, ['D2', 'Ab2', 'D3', 'F3']), (46, 10, ['D2', 'A2', 'F3', 'C4']), (56, 7, ['G1', 'D2', 'Bb2', 'F3'])]:
    add('pad', B(at), pad(ch, B(beats), 620 if at < 12 else 950), .55 if at < 12 else .8)

# act 1: two voices, a step apart, that meet when a trade closes the gap (beats 21, 26, 27, 28)
for i, (a, b) in enumerate([('A4', 'Bb4'), ('F4', 'G4'), ('D4', 'E4'), ('A4', 'Bb4'), ('F4', 'G4'), ('C5', 'D5'), ('A4', 'Bb4'), ('F4', 'G4')]):
    add('pluck', B(13 + i), pluck(hz(a)), .42, -.55)
    add('pluck', B(13 + i) + .1, pluck(hz(b)), .34, .55)
for beat, notes, v in [(21, ['D4', 'A4', 'D5'], .75), (26, ['F4', 'C5'], .5), (27, ['G4', 'D5'], .55), (28, ['A4', 'D5', 'A5'], .7)]:
    for k, n in enumerate(notes):
        add('pluck', B(beat) + k * .012, pluck(hz(n), 2, .8), v * .6, (-.3, .3, 0)[k])
    add('kick', B(beat), kick(), .8)
    add('bell', B(beat), bell(notes[-1]), .1)
for beat in (12, 16, 20, 24):
    add('kick', B(beat), kick(), .55)
for beat in range(22, 32):
    add('hat', B(beat) + BEAT / 2, hat(), .1, .3)
add('fx', B(21) - .8, rise(.78), .12)

# act 2: the fall, drums closing in, a breath, then the bolt
for i, n in enumerate(['A4', 'G4', 'F4', 'E4', 'F4', 'D4', 'Db4', 'D4', 'Bb3', 'A3']):
    add('pluck', B(33 + i), pluck(hz(n), 1.8, .35), .5, (-.35, .35)[i % 2])
for i in range(34, 43):
    add('drum', B(i), drum(58 + (i % 2) * 14), .3 + .05 * (i - 34))
    if i > 38:
        add('drum', B(i) + .2, drum(80), .28)
add('fx', HIT - 2.3, rise(2.12), .34)
add('fx', HIT, crack(), .85)
add('sub', HIT, boom(), 1.15)
add('drum', HIT, drum(50, 1.4), .9)
for t, ns in [(18.6, ['D4', 'A4']), (20.0, ['F4', 'C5', 'F5']), (21.2, ['E4', 'A4'])]:
    for k, n in enumerate(ns):
        add('bell', t + k * .1, bell(n), .3, (-.3, .3, 0)[k])

# the lines weave into the mark, and the bolt completes it
for i in range(12):
    f = hz(['D4', 'F4', 'A4', 'D5'][i % 4]) * (1 if i < 8 else 2 ** (3 / 12))
    add('pluck', 22.6 + i * .2, pluck(f, 1, .45 + i * .03), .2 + .025 * i, (-.5, .5)[i % 2])
add('fx', LAND - 2.6, rise(2.45), .4)
add('sub', LAND, boom(), 1.0)
add('fx', LAND, crack(), .4)
add('drum', LAND, drum(50, 1.4), .8)

# the drop: full kit under the name and the pitch, seven beats a chord
CHORDS = [(['D3', 'F3', 'A3', 'D4'], 'D2'), (['D3', 'F3', 'Bb3', 'D4'], 'Bb1'), (['C3', 'F3', 'A3', 'C4'], 'F2'), (['C3', 'E3', 'G3', 'C4'], 'C2')]
for i in range(64, 92):
    t, (ch, root), k = B(i), CHORDS[((i - 64) // 7) % 4], (i - 64) % 4
    if k in (0, 2):
        add('kick', t, kick(), .95 if k == 0 else .7)
    if k == 2:
        add('snap', t, snap(), .42)
    if k == 3:
        add('kick', t + .2, kick(), .5)
    for h in (0, .1, .2, .3):
        add('hat', t + h, hat(), .13 if h == .2 else .06, .35 if h in (.1, .3) else -.2)
    for h in (0, .2):
        add('bass', t + h, bass(root, .17), .62 if h == 0 else .42)
    for q in range(2):
        add('pluck', t + q * .2, pluck(hz([ch[0], ch[2], ch[3], ch[1]][(i * 2 + q) % 4]) * 2, 1, .6), .3, (-.45, .45)[q])
    if (i - 64) % 7 == 0:
        add('pad', t, pad(ch, B(7), 1500), .75)
for t, n in [(29.2, 'A4'), (30.0, 'D5'), (30.8, 'F5'), (32.8, 'A5')]:
    add('bell', t, bell(n), .32)
add('fx', 32.0, rise(.78), .22)
add('sub', 32.8, boom(2.4), .55)

# the last card: everything stops but the chord and the chain
add('fx', 36.0, rise(.78), .22)
add('sub', 36.8, boom(), .8)
add('pad', 36.8, pad(['D2', 'A2', 'D3', 'F3', 'A3'], 3.0, 1000), .9)
for k, n in enumerate(['D4', 'A4', 'D5', 'F5', 'A5']):
    add('bell', 36.8 + k * .2, bell(n, 4), .24, (-.4, .4, -.2, .2, 0)[k])

# the kick makes room for itself, everything shares one room, then the master
duck = np.ones(N + SR * 4)
for t in [B(i) for i in range(64, 92, 2)] + [HIT, LAND]:
    i, m = int(t * SR), int(SR * .3)
    duck[i:i + m] = np.minimum(duck[i:i + m], .45 + .55 * np.linspace(0, 1, m) ** .7)
LEVEL = dict(tick=.8, drum=.75, pad=.5, pluck=.5, kick=.95, bell=.55, hat=.8, fx=.75, sub=.8, snap=.8, bass=.55)
ROOM = dict(tick=.35, drum=.25, pad=.3, pluck=.45, kick=.03, bell=.6, hat=.1, fx=.35, sub=.04, snap=.3, bass=0)
mix = sum(LEVEL[k] * b * (duck[:, None] if k in ('pad', 'bass', 'pluck') else 1) for k, b in bus.items())
wet = sum(LEVEL[k] * ROOM[k] * b for k, b in bus.items())
size = 1 << 22
for ch in range(2):
    ir = np.concatenate([np.zeros(int(.02 * SR)), filt(noise(2.8), 180, 5200) * np.exp(-T(2.8) / .5)])
    ir /= np.sqrt((ir ** 2).sum())
    mix[:, ch] += np.fft.irfft(np.fft.rfft(wet[:, ch], size) * np.fft.rfft(ir, size), size)[:len(mix)] * .9
mix = np.stack([filt(mix[:N, c], 24, 17000) for c in range(2)], 1)
mix = np.tanh(mix / np.percentile(np.abs(mix), 99.7) * .95)
mix *= .9 / np.abs(mix).max()
mix[-int(.35 * SR):] *= np.linspace(1, 0, int(.35 * SR))[:, None]
with wave.open(sys.argv[1], 'wb') as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes((mix * 32767).astype('<i2').tobytes())
