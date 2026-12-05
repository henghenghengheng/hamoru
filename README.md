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
wireless earbuds work too, with more delay. No headphones? **Speaker mode** turns on the phone's echo
cancellation (as video calls do) and plays only the harmonies out of the speaker;
it's experimental and adds a little delay.

## Pages

- `index.html`: the harmoniser, built for iPhone Safari.
- `latency.html`: a latency test. It plays short pings into your
  headphones, times how long they take to come back into the mic, and
  reports the median in milliseconds. A Monitor mode lets you hear your
  own voice with that delay and nothing else.
- `loop.html`: **Huí 回**, a separate four-bank loop machine (A–D) that is
  hosted here for now but isn't part of Hamoru or linked from it. Modelled on KORG's loopers.
  All banks share one tempo-locked loop length, with a count-in, a click,
  overdub, undo and clear. Recordings are shifted by the latency the test
  measured, so they land on the beat. It has its own Speaker mode (echo
  cancellation on, live voice off) for looping out loud without headphones,
  with a Clap check (clap along to 8 clicks) that measures the speaker's real delay.
  With headphones, after each new take it checks where the notes start against the beat; if they
  sit consistently early or late it slides the loop into place and learns the
  difference for the next takes.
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

The latency detector and the loop engine have tests that run in Node:

    node --test tests/latency-meter.test.js tests/loop-core.test.js tests/auto-level.test.js tests/note-follow.test.js tests/harmony-dsp.test.js tests/chord-guess.test.js
