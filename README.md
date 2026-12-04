# Hamoru

A live vocal harmoniser you play with your hands. Sing into the mic; the
camera counts how many fingers you hold up, and each finger adds a
harmony voice in key.

ハモる (hamoru) — Japanese for singing in harmony.

## Running it

No build step, no server code. Open `index.html` over HTTPS (GitHub
Pages, any static host) or on `localhost` (`python3 -m http.server`).
Browsers only give camera and microphone access to secure pages, so
opening it as a `file://` URL won't work.

Use **headphones**. Wired EarPods give the lowest delay; AirPods and other
wireless earbuds work too, with more delay. The phone's speaker feeds back into the mic.

## Pages

- `index.html`: the harmoniser, built for iPhone Safari.
- `latency.html`: a latency test. It plays short pings into your
  headphones, times how long they take to come back into the mic, and
  reports the median in milliseconds. A Monitor mode lets you hear your
  own voice with that delay and nothing else.
- `desktop.html`: an earlier version for desktop Chrome.

## Fingers

| Fingers | Adds |
|---|---|
| 0 / fist | harmonies off |
| 1 | 3rd above |
| 2 | 5th above |
| 3 | octave below |
| 4 | octave above |
| 5 | 6th above |

## Tests

The latency detector's logic has tests that run in Node:

    node --test tests/latency-meter.test.js
